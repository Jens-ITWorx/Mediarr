import { z } from "zod";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, lstat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { down as rollbackRepairReceipts } from "../../../packages/database/src/migrations/0144_integrity_repair_receipts.js";
import { JobEngine, type DomainEvent } from "@mediarr/jobs";
import { RecycleBin, OwnershipGraph, captureDurableMediaIntegrityEvidence } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { createUser } from "./services/users.js";
import { IntegrityRepairExecutor } from "./services/integrityRepairExecutor.js";
import { staleFileRecordRepair, proveRecordAbsence } from "./services/staleFileRecordRepair.js";
import { podcastCorruptionRepair } from "./services/podcastCorruptionRepair.js";

let ctx: TestDbContext,
  dir: string,
  root: RegisteredRoot,
  engine: JobEngine,
  executor: IntegrityRepairExecutor,
  actor: string,
  allowed: boolean;
let beforeArchiveAuthorize: (() => Promise<void>) | undefined;
let beforeFinal: (() => Promise<void>) | undefined;
let crashAfterRecycle = false;
let published: DomainEvent[] = [];
let onRunSettled: (() => void) | undefined;
const scope = { adult: false };
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-integrity-record-"));
  root = { id: "podcast", kind: "library", domain: "podcast", path: dir, writable: true };
  actor = (
    await createUser(ctx.handle.db, {
      username: "repair-admin",
      password: "fixture-long-password",
      role: "admin",
    })
  ).id;
  beforeFinal = undefined;
  beforeArchiveAuthorize = undefined;
  crashAfterRecycle = false;
  published = [];
  onRunSettled = undefined;
  allowed = true;
  engine = new JobEngine(ctx.handle.db, { pollMs: 10, leaseMs: 60_000 });
  executor = new IntegrityRepairExecutor({
    db: ctx.handle.db,
    enqueue: (t, p, o) => engine.enqueue(t, p, o),
    jobStatus: async (id) => (await engine.get(id))?.status ?? null,
    appendEvent: async () => {},
    publishCommitted: async (event) => {
      published.push(event);
    },
    authorize: async () => allowed,
  });
  executor.register(
    staleFileRecordRepair({
      roots: () => [root],
      authorize: async () => {
        await beforeArchiveAuthorize?.();
        return allowed;
      },
    })
  );
  const realRecycler = testRecycler(new RecycleBin(ctx.handle.db, path.join(dir, ".recycle")));
  const definition = podcastCorruptionRepair({
    roots: () => [root],
    authorize: async () => allowed,
    allowsDestructive: async () => allowed,
    recycler: {
      ...realRecycler,
      recycleFileReviewedFenced: async (file, reason, reviewed, fence) => {
        await beforeFinal?.();
        return realRecycler.recycleFileReviewedFenced!(file, reason, reviewed, fence);
      },
    },
  });
  executor.register({
    ...definition,
    execute: async (step) => {
      const result = await definition.execute(step);
      if (crashAfterRecycle && step.step.kind === "recycle-podcast-corruption") {
        crashAfterRecycle = false;
        throw new Error(
          "fixture crash after journal+metadata completion before generic acknowledgment"
        );
      }
      return result;
    },
  });
  engine.registerHandler("integrity.repair-execute", async (job) => {
    try {
      return await executor.run(job);
    } finally {
      onRunSettled?.();
    }
  });
});
afterEach(async () => {
  await engine?.stop();
  await ctx?.cleanup();
  await rm(dir, { recursive: true, force: true });
});

async function asset(present = false) {
  const id = randomUUID(),
    file = path.join(dir, `${id}.flac`),
    now = nowIso(),
    stat = await lstat(dir);
  if (present) await writeFile(file, "synthetic-corrupt-flac-fixture");
  const source = present ? await lstat(file) : stat;
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: file,
      size_bytes: present ? source.size : 1,
      mtime: source.mtime.toISOString(),
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: new Date(Date.now() - 7 * 3600_000).toISOString(),
      updated_at: now,
      device_id: String(source.dev),
      inode: String(source.ino),
      link_count: 1,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return { id, file };
}
async function run(classId: string, target: unknown) {
  const review = await executor.createPlan(classId, target, actor, scope, randomUUID());
  const job = await executor.execute(review.plan.id, review.token, actor, scope, randomUUID());
  await engine.start();
  await expect
    .poll(async () => (await engine.get(job.jobId))?.status, { timeout: 5000 })
    .toMatch(/succeeded|failed/);
  return executor.getPlan(review.plan.id, scope);
}

it("archives only the absent unused metadata atomically under the real job fence and retains the exact beforeimage", async () => {
  const a = await asset();
  const before = await ctx.handle.db
    .selectFrom("file_assets")
    .selectAll()
    .where("id", "=", a.id)
    .executeTakeFirstOrThrow();
  const done = await run("stale-record.forget-absent-unreferenced", { assetId: a.id });
  expect(done.status).toBe("completed");
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", a.id)
      .executeTakeFirst()
  ).toBeUndefined();
  const receipt = await ctx.handle.db
    .selectFrom("file_record_retirements")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(JSON.parse(receipt.before_image)).toEqual(before);
  expect(receipt.plan_id).toBe(done.id);
  await expect(rollbackRepairReceipts(ctx.handle.db)).rejects.toThrow(
    "Cannot discard integrity recovery evidence"
  );
  expect(JSON.stringify(done)).not.toContain(dir);
});

it("refuses a present file, an unknown device, a new reference and an unprivileged actor without deleting metadata", async () => {
  const a = await asset(true);
  await expect(
    executor.dryRun("stale-record.forget-absent-unreferenced", { assetId: a.id }, actor, scope)
  ).rejects.toThrow();
  const b = await asset();
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ device_id: null })
    .where("id", "=", b.id)
    .execute();
  await expect(
    executor.dryRun("stale-record.forget-absent-unreferenced", { assetId: b.id }, actor, scope)
  ).rejects.toThrow();
  const c = await asset();
  const review = await executor.createPlan(
    "stale-record.forget-absent-unreferenced",
    { assetId: c.id },
    actor,
    scope,
    randomUUID()
  );
  await ctx.handle.db
    .insertInto("file_quality_overrides")
    .values({ file_asset_id: c.id, quality: "FLAC", reason: "fixture", set_at: nowIso() } as never)
    .execute();
  await expect(
    executor.execute(review.plan.id, review.token, actor, scope, randomUUID())
  ).rejects.toThrow();
  const d = await asset();
  await ctx.handle.db.updateTable("users").set({ role: "user" }).where("id", "=", actor).execute();
  await expect(
    executor.dryRun("stale-record.forget-absent-unreferenced", { assetId: d.id }, actor, scope)
  ).rejects.toThrow();
  expect((await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).length).toBe(4);
  expect(await readFile(a.file, "utf8")).toBe("synthetic-corrupt-flac-fixture");
});

it("does not archive an inventory record when its file appears during the final asynchronous authorization", async () => {
  const a = await asset();
  beforeArchiveAuthorize = async () => {
    await writeFile(a.file, "arrived during authorization");
  };
  const done = await run("stale-record.forget-absent-unreferenced", { assetId: a.id });
  expect(done.status).toBe("refused");
  expect(await ctx.handle.db.selectFrom("file_record_retirements").selectAll().execute()).toEqual(
    []
  );
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select("id")
      .where("id", "=", a.id)
      .executeTakeFirst()
  ).toBeDefined();
  expect(await readFile(a.file, "utf8")).toBe("arrived during authorization");
});

it("retains exact native bigint parent identities and nanosecond timestamps in serializable absence evidence", async () => {
  const stat = await lstat(dir, { bigint: true });
  const proof = await proveRecordAbsence(dir, path.join(dir, "absent.flac"), stat.dev.toString());
  expect(proof.parents).toEqual([
    {
      path: path.resolve(dir),
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
      ctimeNs: stat.ctimeNs.toString(),
      mtimeNs: stat.mtimeNs.toString(),
    },
  ]);
  expect(JSON.parse(JSON.stringify(proof))).toEqual(proof);
});

async function podcast(conclusive = true, audio = { container: "flac", codec: "flac" }, healthy = false, nativeBytes?: Buffer) {
  const a = await asset(true),
    episodeId = randomUUID(),
    showId = randomUUID(),
    now = nowIso();
  for (const [id, kind] of [
    [episodeId, "podcast-episode"],
    [showId, "podcast-show"],
  ] as const)
    await ctx.handle.db
      .insertInto("media_identities")
      .values({ id, kind, created_at: now, updated_at: now } as never)
      .execute();
  await ctx.handle.db
    .insertInto("podcast_shows")
    .values({
      identity_id: showId,
      title: "Fixture Cast",
      feed_url: `https://fixture.invalid/${showId}`,
      monitored: 1,
      created_at: now,
      updated_at: now,
    } as never)
    .execute();
  await ctx.handle.db
    .insertInto("podcast_episodes")
    .values({
      identity_id: episodeId,
      show_identity_id: showId,
      guid: episodeId,
      title: "Fixture episode",
      monitored: 1,
      wanted: 0,
      file_asset_id: a.id,
      created_at: now,
      updated_at: now,
    } as never)
    .execute();
  if (nativeBytes) {
    await writeFile(a.file, nativeBytes);
    const source = await lstat(a.file);
    await ctx.handle.db.updateTable("file_assets")
      .set({ size_bytes: source.size, mtime: source.mtime.toISOString() })
      .where("id", "=", a.id).execute();
  }
  const captured = await captureDurableMediaIntegrityEvidence(a.file, {
    hasAudio: true,
    ...(nativeBytes ? {} : {
    toolVersionRunner: async () => "fixture FFmpeg",
    corruptionRunner: async () =>
      healthy ? { ok: true, verifiedAudio: audio } : conclusive
        ? {
            ok: false,
            failureKind: "decode_frame_errors", contentProtection: "clear",
            verifiedAudio: audio,
          }
        : { ok: false },
    }),
    audioFingerprintRunner: async () => null,
  });
  expect(captured.status).toBe("captured");
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ media_info: JSON.stringify({ integrity: captured.record }) })
    .where("id", "=", a.id)
    .execute();
  return { ...a, episodeId, showId, target: { episodeId, fileAssetId: a.id } };
}

it("recycles one explicitly conclusive FLAC attachment through the durable journal, then existing gap CAS preserves identity/pointer/monitoring", async () => {
  const p = await podcast();
  const original = await readFile(p.file);
  const done = await run("corruption.podcast-recycle", p.target);
  expect(
    done.status,
    JSON.stringify({
      done,
      journals: await ctx.handle.db
        .selectFrom("import_plans")
        .select(["status", "error"])
        .execute(),
      ops: await ctx.handle.db.selectFrom("file_operations").select(["state", "error"]).execute(),
    })
  ).toBe("completed");
  expect(done.steps.map((s) => s.status)).toEqual(["done", "done"]);
  const episode = await ctx.handle.db
    .selectFrom("podcast_episodes")
    .selectAll()
    .where("identity_id", "=", p.episodeId)
    .executeTakeFirstOrThrow();
  expect(episode).toMatchObject({
    show_identity_id: p.showId,
    file_asset_id: p.id,
    monitored: 1,
    wanted: 1,
  });
  expect(await ctx.handle.db.selectFrom("file_record_retirements").selectAll().execute()).toEqual(
    []
  );
  const recycle = await ctx.handle.db
    .selectFrom("recycle_items")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(await readFile(recycle.recycle_path)).toEqual(original);
  expect(
    await ctx.handle.db.selectFrom("integrity_podcast_repairs").selectAll().execute()
  ).toHaveLength(1);
  expect(JSON.stringify(done)).not.toContain(dir);
});

it.each([
  ["mp3", "mp3"], ["aac", "aac"], ["ogg", "opus"], ["ogg", "vorbis"],
  ["mov,mp4,m4a,3gp,3g2,mj2", "aac"], ["mov,mp4,m4a,3gp,3g2,mj2", "alac"],
])("journal-recycles conclusive %s/%s audio while preserving the episode and healthy sibling", async (container, codec) => {
  const p = await podcast(true, { container, codec });
  const sibling = await podcast(true, { container, codec }, true);
  const original = await readFile(p.file);
  const done = await run("corruption.podcast-recycle", p.target);
  expect(done.status).toBe("completed");
  const episode = await ctx.handle.db.selectFrom("podcast_episodes").selectAll()
    .where("identity_id", "=", p.episodeId).executeTakeFirstOrThrow();
  expect(episode).toMatchObject({ file_asset_id: p.id, monitored: 1, wanted: 1 });
  const recycled = await ctx.handle.db.selectFrom("recycle_items").selectAll().executeTakeFirstOrThrow();
  expect(await readFile(recycled.recycle_path)).toEqual(original);
  expect(await readFile(sibling.file)).toEqual(original);
  expect(await ctx.handle.db.selectFrom("podcast_episodes").select(["wanted", "file_asset_id"])
    .where("identity_id", "=", sibling.episodeId).executeTakeFirstOrThrow())
    .toEqual({ wanted: 0, file_asset_id: sibling.id });
});

it.each([
  { container: "mp3", codec: "unknown" }, { container: "unknown", codec: "mp3" },
  { container: "", codec: "aac" }, { container: "ogg", codec: "../../host" },
])("holds conclusive audio diagnostics with invalid identification %j", async (audio) => {
  const p = await podcast(true, audio);
  await expect(executor.dryRun("corruption.podcast-recycle", p.target, actor, scope)).rejects.toThrow();
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect(await readFile(p.file, "utf8")).toBe("synthetic-corrupt-flac-fixture");
});

it.skipIf(process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE !== "1")("repairs native AAC frame errors through the real durable job and journal while healthy native AAC is refused", async () => {
  const execute = promisify(execFile);
  const healthyPath = path.join(dir, "native-healthy.aac");
  await execute("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=997:sample_rate=48000:duration=2", "-c:a", "aac", healthyPath]);
  const healthyBytes = await readFile(healthyPath);
  const packets = JSON.parse((await execute("ffprobe", ["-v", "error", "-show_packets", "-of", "json", healthyPath])).stdout).packets as { pos: string; size: string }[];
  const brokenBytes = Buffer.from(healthyBytes);
  // Keep ADTS headers/probe identity intact, but invalidate every raw AAC payload.
  // FFmpeg 6.1's integer error-rate division only attests exit 69 when all frames fail.
  for (const packet of packets) {
    const position = Number(packet.pos), size = Number(packet.size);
    expect(Number.isSafeInteger(position) && position >= 0).toBe(true);
    expect(position + size).toBeLessThanOrEqual(healthyBytes.length);
    expect(healthyBytes[position]).toBe(0xff);
    expect(healthyBytes[position + 1]! & 0xf0).toBe(0xf0);
    const headerBytes = (healthyBytes[position + 1]! & 1) === 1 ? 7 : 9;
    expect(size).toBeGreaterThan(headerBytes);
    brokenBytes.fill(0, position + headerBytes, position + size);
  }
  const corruptProof = path.join(dir, "native-corrupt-proof.aac");
  await writeFile(corruptProof, brokenBytes);
  await expect(execute("ffmpeg", ["-nostdin", "-v", "error", "-max_error_rate", "0", "-err_detect", "crccheck+explode", "-i", corruptProof, "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"], { timeout: 30_000 })).rejects.toMatchObject({ code: 69 });
  // The misleading .flac attachment filename deliberately proves that native bytes decide format.
  const broken = await podcast(true, undefined, false, brokenBytes);
  const healthy = await podcast(true, undefined, false, healthyBytes);
  const mediaInfo = await ctx.handle.db.selectFrom("file_assets").select("media_info")
    .where("id", "=", broken.id).executeTakeFirstOrThrow();
  expect(JSON.parse(mediaInfo.media_info!).integrity).toMatchObject({
    contractVersion: "media-integrity-v2", tool: { name: "ffmpeg", status: "available" },
    evidence: { status: "corrupt", corruptionOutcome: "ffmpeg-frame-errors-v1", verifiedAudio: { container: "aac", codec: "aac" } },
  });
  await expect(executor.dryRun("corruption.podcast-recycle", healthy.target, actor, scope)).rejects.toThrow();
  const done = await run("corruption.podcast-recycle", broken.target);
  expect(done.status).toBe("completed");
  const recycled = await ctx.handle.db.selectFrom("recycle_items").selectAll().executeTakeFirstOrThrow();
  expect(await readFile(recycled.recycle_path)).toEqual(brokenBytes);
  expect(await readFile(healthy.file)).toEqual(healthyBytes);
  expect(await ctx.handle.db.selectFrom("podcast_episodes").select(["wanted", "monitored", "file_asset_id"])
    .where("identity_id", "=", broken.episodeId).executeTakeFirstOrThrow())
    .toEqual({ wanted: 1, monitored: 1, file_asset_id: broken.id });
}, 30_000);

it("unknown/custom false and Observe cannot authorize Podcast recycling", async () => {
  const p = await podcast(false);
  await expect(
    executor.dryRun("corruption.podcast-recycle", p.target, actor, scope)
  ).rejects.toThrow();
  const q = await podcast();
  allowed = false;
  expect(
    (await executor.dryRun("corruption.podcast-recycle", q.target, actor, scope)).canExecute
  ).toBe(false);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect(await readFile(q.file, "utf8")).toBe("synthetic-corrupt-flac-fixture");
});

it("also archives a previously marked-missing unused record, while private roots remain concealed", async () => {
  const a = await asset();
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ missing_since: nowIso() })
    .where("id", "=", a.id)
    .execute();
  expect(
    (await executor.findings("stale-record.forget-absent-unreferenced", scope)).map(
      (f) => f.target.assetId
    )
  ).toContain(a.id);
  expect((await run("stale-record.forget-absent-unreferenced", { assetId: a.id })).status).toBe(
    "completed"
  );
  const hidden = await asset();
  root = { ...root, domain: "adult" };
  expect(await executor.findings("stale-record.forget-absent-unreferenced", scope)).toEqual([]);
  await expect(
    executor.dryRun("stale-record.forget-absent-unreferenced", { assetId: hidden.id }, actor, scope)
  ).rejects.toMatchObject({ statusCode: 404 });
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select("id")
      .where("id", "=", hidden.id)
      .executeTakeFirst()
  ).toBeDefined();
});

it("a revoked real job generation at the final callback cannot consume the source or claim successful completion", async () => {
  const p = await podcast();
  const review = await executor.createPlan(
    "corruption.podcast-recycle",
    p.target,
    actor,
    scope,
    randomUUID()
  );
  const job = await executor.execute(review.plan.id, review.token, actor, scope, randomUUID());
  beforeFinal = async () => {
    await engine.requestCancel(job.jobId);
  };
  await engine.start();
  await expect
    .poll(async () => (await engine.get(job.jobId))?.status, { timeout: 5000 })
    .toBe("cancelled");
  expect(await readFile(p.file, "utf8")).toBe("synthetic-corrupt-flac-fixture");
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  expect((await executor.getPlan(review.plan.id, scope)).status).not.toBe("completed");
});

it("holds a shared canonical attachment and live torrent ownership instead of advertising a recyclable finding", async () => {
  const p = await podcast();
  const other = randomUUID(),
    now = nowIso();
  await ctx.handle.db
    .insertInto("media_identities")
    .values({ id: other, kind: "podcast-episode", created_at: now, updated_at: now } as never)
    .execute();
  const original = await ctx.handle.db
    .selectFrom("podcast_episodes")
    .selectAll()
    .where("identity_id", "=", p.episodeId)
    .executeTakeFirstOrThrow();
  await ctx.handle.db
    .insertInto("podcast_episodes")
    .values({ ...original, identity_id: other, guid: other })
    .execute();
  await expect(
    executor.dryRun("corruption.podcast-recycle", p.target, actor, scope)
  ).rejects.toMatchObject({ statusCode: 409 });
  await ctx.handle.db.deleteFrom("podcast_episodes").where("identity_id", "=", other).execute();
  await new OwnershipGraph(ctx.handle.db).ingestTorrent({
    clientId: "fixture-client",
    hash: "f".repeat(40),
    name: "own source",
    content: [
      { relPath: path.basename(p.file), absPath: p.file, sizeBytes: (await lstat(p.file)).size },
    ],
  });
  await expect(
    executor.dryRun("corruption.podcast-recycle", p.target, actor, scope)
  ).rejects.toMatchObject({ statusCode: 409 });
  expect(await readFile(p.file, "utf8")).toBe("synthetic-corrupt-flac-fixture");
  expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
});

it("calls Podcast privacy with the actual target and database, concealing a positive current adult-file association", async () => {
  const p = await podcast();
  const definition = podcastCorruptionRepair({
    roots: () => [root],
    authorize: async () => true,
    allowsDestructive: async () => true,
    recycler: {
      recycleFile: async () => {
        throw new Error("Privacy-only fixture must never recycle");
      },
    },
  });
  expect(await definition.isAdult(p.target, ctx.handle.db)).toBe(false);
  const scene = randomUUID(),
    now = nowIso();
  await ctx.handle.db
    .insertInto("media_identities")
    .values({ id: scene, kind: "scene", created_at: now, updated_at: now } as never)
    .execute();
  await ctx.handle.db
    .insertInto("adult_scenes")
    .values({
      identity_id: scene,
      title: "Private fixture association",
      studio: null,
      site: null,
      release_date: null,
      performers: null,
      monitored: 1,
      file_asset_id: p.id,
    })
    .execute();
  expect(await definition.isAdult(p.target, ctx.handle.db)).toBe(true);
  await expect(
    executor.dryRun("corruption.podcast-recycle", p.target, actor, scope)
  ).rejects.toMatchObject({ statusCode: 404 });
  expect(await executor.findings("corruption.podcast-recycle", scope)).toEqual([]);
  expect(await readFile(p.file, "utf8")).toBe("synthetic-corrupt-flac-fixture");
});

it("cannot overwrite successor step state when the real generation changes after the last read-only check", async () => {
  let effects = 0;
  executor.register({
    id: "fixture-generation-race",
    label: "Fixture",
    description: "Fixture",
    effect: "database",
    targetSchema: z.object({ assetId: z.string().uuid() }),
    isAdult: async () => false,
    plan: async () => ({
      revision: "fixture",
      resourceRef: null,
      title: "Fixture",
      summary: {},
      mutationOp: "fixture.write",
      steps: [{ kind: "fixture", description: "Fixture", params: {}, preconditions: {} }],
    }),
    check: async (step) => {
      await step.assertActive!();
      await ctx.handle.db
        .updateTable("jobs")
        .set((eb) => ({ execution_generation: eb("execution_generation", "+", 1) }))
        .where("id", "=", step.jobId!)
        .execute();
      await ctx.handle.db
        .updateTable("integrity_repair_steps")
        .set({ status: "done", result: JSON.stringify({ status: "successor" }) })
        .where("plan_id", "=", step.planId)
        .execute();
      return { state: "ready" };
    },
    execute: async () => {
      effects++;
      return { status: "old-worker" };
    },
  });
  const review = await executor.createPlan(
    "fixture-generation-race",
    { assetId: randomUUID() },
    actor,
    scope,
    randomUUID()
  );
  const job = await executor.execute(review.plan.id, review.token, actor, scope, randomUUID());
  const settled = new Promise<void>((resolve) => {
    onRunSettled = resolve;
  });
  await engine.start();
  await settled;
  const step = await ctx.handle.db
    .selectFrom("integrity_repair_steps")
    .selectAll()
    .where("plan_id", "=", review.plan.id)
    .executeTakeFirstOrThrow();
  expect(step.status).toBe("done");
  expect(JSON.parse(step.result!)).toEqual({ status: "successor" });
  expect(effects).toBe(0);
  expect(
    await ctx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "like", "integrity.repair.%")
      .execute()
  ).toEqual([]);
  expect(published).toEqual([]);
  await ctx.handle.db
    .updateTable("jobs")
    .set({ status: "cancelled", cancel_requested: 1 })
    .where("id", "=", job.jobId)
    .execute();
});

it("rolls back runner success and its audit together when the generation is lost before commit, publishing no rolled-back event", async () => {
  executor.register({
    id: "fixture-commit-race",
    label: "Fixture",
    description: "Fixture",
    effect: "database",
    targetSchema: z.object({ assetId: z.string().uuid() }),
    isAdult: async () => false,
    plan: async () => ({
      revision: "fixture",
      resourceRef: null,
      title: "Fixture",
      summary: {},
      mutationOp: "fixture.write",
      steps: [{ kind: "fixture", description: "Fixture", params: {}, preconditions: {} }],
    }),
    check: async () => ({ state: "ready" }),
    execute: async () => ({ status: "fixture-effect" }),
  });
  const review = await executor.createPlan(
    "fixture-commit-race",
    { assetId: randomUUID() },
    actor,
    scope,
    randomUUID()
  );
  const job = await executor.execute(review.plan.id, review.token, actor, scope, randomUUID());
  await sql`create trigger fixture_revoke_audit after insert on events when new.type = 'integrity.repair.step'
    begin update jobs set execution_generation = execution_generation + 1 where id = ${sql.lit(job.jobId)}; end`.execute(
    ctx.handle.db
  );
  await engine.start();
  await expect
    .poll(async () => (await engine.get(job.jobId))?.status, { timeout: 5000 })
    .toBe("succeeded");
  const done = await executor.getPlan(review.plan.id, scope);
  expect(done.status).toBe("failed");
  expect(done.steps[0]!.status).toBe("failed");
  expect(
    await ctx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "integrity.repair.step")
      .execute()
  ).toEqual([]);
  expect(
    published.some(
      (event) =>
        event.type === "integrity.repair.step" || event.type === "integrity.repair.completed"
    )
  ).toBe(false);
  expect(published.filter((event) => event.type === "integrity.repair.failed")).toHaveLength(1);
});

it("resumes the metadata continuation from its exact completed journal without recycling twice", async () => {
  const p = await podcast();
  crashAfterRecycle = true;
  const interrupted = await run("corruption.podcast-recycle", p.target);
  expect(interrupted.status).toBe("failed");
  expect(
    (
      await ctx.handle.db
        .selectFrom("podcast_episodes")
        .select("wanted")
        .where("identity_id", "=", p.episodeId)
        .executeTakeFirstOrThrow()
    ).wanted
  ).toBe(0);
  const resumed = await executor.execute(interrupted.id, null, actor, scope, randomUUID());
  await expect
    .poll(async () => (await engine.get(resumed.jobId))?.status, { timeout: 5000 })
    .toBe("succeeded");
  const done = await executor.getPlan(interrupted.id, scope);
  expect(done.status).toBe("completed");
  expect(done.steps.map((s) => s.status)).toEqual(["already_done", "done"]);
  expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toHaveLength(1);
  expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toHaveLength(1);
});

it.each(["admin", "observe", "root"] as const)(
  "rechecks %s at the final source-consuming callback",
  async (race) => {
    const p = await podcast();
    beforeFinal = async () => {
      if (race === "admin")
        await ctx.handle.db
          .updateTable("users")
          .set({ role: "user" })
          .where("id", "=", actor)
          .execute();
      if (race === "observe") allowed = false;
      if (race === "root") root = { ...root, writable: false };
    };
    const done = await run("corruption.podcast-recycle", p.target);
    expect(done.status).toBe("refused");
    expect(await readFile(p.file, "utf8")).toBe("synthetic-corrupt-flac-fixture");
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db
        .selectFrom("podcast_episodes")
        .selectAll()
        .where("identity_id", "=", p.episodeId)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ wanted: 0, monitored: 1, file_asset_id: p.id });
  }
);
