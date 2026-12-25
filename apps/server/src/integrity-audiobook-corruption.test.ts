// Exact-part Audiobook corruption acceptance; preserves sibling files and canonical wishes.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  BookRepository,
  IdentityRepository,
  FileAssetRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import {
  captureDurableMediaIntegrityEvidence,
  OwnershipGraph,
  statIdentity,
} from "@mediarr/storage";
import { buildApp } from "./app.js";
import { JobEngine } from "@mediarr/jobs";
import { IntegrityRepairExecutor } from "./services/integrityRepairExecutor.js";
import { audiobookCorruptionRepair } from "./services/audiobookCorruptionRepair.js";
import { createRuntime } from "./services/runtime.js";

const findingClass = "corruption.audiobook-part-recycle";
const scope = { adult: false };

describe.each(await testDialects())("reviewed Audiobook part corruption [$name]", ({ create }) => {
  let ctx: TestDbContext,
    runtime: ReturnType<typeof createRuntime>,
    app: Awaited<ReturnType<typeof buildApp>>;
  let dir: string, library: string, actor: string, editionId: string, representationId: string;
  let broken: { partId: string; assetId: string; file: string }, healthy: typeof broken;
  const db = () => ctx.handle.db;
  const target = () => ({ partId: broken.partId, fileAssetId: broken.assetId });

  async function part(number: number, corrupt: boolean) {
    await mkdir(path.join(library, "edition"), { recursive: true });
    const file = path.join(library, "edition", `part-${number}.flac`);
    await writeFile(
      file,
      corrupt ? "owned corrupt Audiobook part" : "owned healthy Audiobook part"
    );
    const asset = await new FileAssetRepository(db()).upsertByPath({
      path: file,
      ...(await statIdentity(file)),
    });
    await new OwnershipGraph(db()).ingestLibraryFile(asset.id, file);
    const captured = await captureDurableMediaIntegrityEvidence(file, {
      hasAudio: true,
      toolVersionRunner: async () => "fixture FFmpeg",
      corruptionRunner: async () =>
        corrupt
          ? {
              ok: false,
              failureKind: "decode_frame_errors",
              contentProtection: "clear",
              verifiedAudio: { container: "flac", codec: "flac" },
            }
          : { ok: true },
      audioFingerprintRunner: async () => `SHA256=${"ab".repeat(32)}`,
    });
    if (!captured.record) throw new Error("fixture source changed");
    await db()
      .updateTable("file_assets")
      .set({
        media_info: JSON.stringify({
          container: "flac",
          video: null,
          audio: [{ codec: "flac", channels: 1, language: null }],
          integrity: captured.record,
        }),
      })
      .where("id", "=", asset.id)
      .execute();
    const partId = randomUUID();
    await db()
      .insertInto("audiobook_parts")
      .values({
        id: partId,
        representation_id: representationId,
        disc_number: 1,
        part_number: number,
        file_asset_id: asset.id,
        title: `Part ${number}`,
        duration_seconds: 60,
        status: "present",
      })
      .execute();
    return { partId, assetId: asset.id, file };
  }

  beforeEach(async () => {
    ctx = await create();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-audiobook-corruption-"));
    library = path.join(dir, "library");
    await mkdir(library);
    const books = new BookRepository(db());
    const authorId = await books.createAuthor({ name: "Integrity Audiobook author" });
    const workId = await books.addWork(authorId, { title: "Integrity Audiobook work" });
    editionId = await new IdentityRepository(db()).create("audiobook-edition");
    const stamp = nowIso();
    await db()
      .insertInto("audiobook_editions")
      .values({
        identity_id: editionId,
        work_identity_id: workId,
        subtitle: "Owned narration",
        language: "en",
        abridged: 0,
        publisher: "Owned fixture publisher",
        publication_date: "2020-01-01",
        isbn: null,
        total_duration_seconds: 120,
        expected_part_count: 2,
        quality_profile_id: null,
        monitored: 1,
        manual_locks: "[]",
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    await db()
      .insertInto("audiobook_narrators")
      .values({
        edition_identity_id: editionId,
        position: 0,
        name: "Owned narrator",
        sort_name: "narrator, owned",
      })
      .execute();
    const rootId = await new RootFolderRepository(db()).create({
      domain: "audiobook",
      label: "Owned Audiobook root",
      path: library,
    });
    await db()
      .insertInto("audiobook_desired_assignments")
      .values({
        edition_identity_id: editionId,
        quality_profile_id: null,
        root_folder_id: rootId,
        audio_target: JSON.stringify({ version: 1, tier: "lossless", codec: "flac" }),
        revision: 1,
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    representationId = randomUUID();
    await db()
      .insertInto("audiobook_representations")
      .values({
        id: representationId,
        edition_identity_id: editionId,
        kind: "multi-file",
        container: "flac",
        quality: "owned",
        source: "acquired",
        total_duration_seconds: 120,
        part_count: 2,
        is_default: 1,
        status: "filled",
        provenance: null,
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    await db()
      .insertInto("audiobook_chapters")
      .values([
        {
          id: randomUUID(),
          edition_identity_id: editionId,
          idx: 0,
          title: "Owned chapter one",
          start_seconds: 0,
          end_seconds: 60,
          source: "manual",
          locked: 1,
          provenance: null,
        },
        {
          id: randomUUID(),
          edition_identity_id: editionId,
          idx: 1,
          title: "Owned chapter two",
          start_seconds: 60,
          end_seconds: 120,
          source: "manual",
          locked: 1,
          provenance: null,
        },
      ])
      .execute();
    broken = await part(1, true);
    healthy = await part(2, false);
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, audiobook: library } };
    runtime = createRuntime(db(), { dataDir: dir, appConfig: config, pollMs: 20 });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: {
        username: "audiobook-integrity-admin",
        password: "disposable-audiobook-fixture-password",
      },
    });
    expect(setup.statusCode).toBeLessThan(300);
    actor = (
      await db()
        .selectFrom("users")
        .select("id")
        .where("username", "=", "audiobook-integrity-admin")
        .executeTakeFirstOrThrow()
    ).id;
    await runtime.mode.setObserve(false);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime?.stop();
    await app?.close();
    await ctx?.cleanup();
    if (dir) {
      const resolved = path.resolve(dir);
      if (
        path.dirname(resolved) !== path.resolve(tmpdir()) ||
        !path.basename(resolved).startsWith("mediarr-audiobook-corruption-")
      )
        throw new Error("Refuse cleanup outside the owned temporary fixture directory");
      await rm(resolved, { recursive: true, force: true });
    }
  });

  async function wishes() {
    return {
      authors: await db().selectFrom("authors").selectAll().execute(),
      works: await db().selectFrom("works").selectAll().execute(),
      editions: await db().selectFrom("audiobook_editions").selectAll().execute(),
      desired: await db().selectFrom("audiobook_desired_assignments").selectAll().execute(),
      narrators: await db()
        .selectFrom("audiobook_narrators")
        .selectAll()
        .orderBy("position")
        .execute(),
      chapters: await db().selectFrom("audiobook_chapters").selectAll().orderBy("idx").execute(),
    };
  }

  it("recycles only the verified corrupt part and preserves healthy parts, timeline, identity and wishes", async () => {
    const before = await wishes();
    const sibling = await db()
      .selectFrom("audiobook_parts")
      .selectAll()
      .where("id", "=", healthy.partId)
      .executeTakeFirstOrThrow();
    const reviewed = await runtime.integrityRepairs.createPlan(
      findingClass,
      target(),
      actor,
      scope,
      randomUUID()
    );
    const queued = await runtime.integrityRepairs.execute(
      reviewed.plan.id,
      reviewed.token,
      actor,
      scope,
      randomUUID()
    );
    await runtime.engine.start();
    await expect
      .poll(async () => (await runtime.engine.get(queued.jobId))?.status, { timeout: 5000 })
      .toMatch(/succeeded|failed/);
    const done = await runtime.integrityRepairs.getPlan(reviewed.plan.id, scope);
    expect(done.status).toBe("completed");
    expect(await readFile(healthy.file, "utf8")).toBe("owned healthy Audiobook part");
    await expect(readFile(broken.file)).rejects.toMatchObject({ code: "ENOENT" });
    const recycled = await db().selectFrom("recycle_items").selectAll().execute();
    expect(recycled).toHaveLength(1);
    expect(await readFile(recycled[0]!.recycle_path, "utf8")).toBe("owned corrupt Audiobook part");
    expect(
      await db()
        .selectFrom("audiobook_parts")
        .selectAll()
        .where("id", "=", healthy.partId)
        .executeTakeFirstOrThrow()
    ).toEqual(sibling);
    expect(
      await db()
        .selectFrom("audiobook_parts")
        .select(["status", "file_asset_id"])
        .where("id", "=", broken.partId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "missing", file_asset_id: broken.assetId });
    expect(
      (
        await db()
          .selectFrom("audiobook_representations")
          .select("status")
          .where("id", "=", representationId)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("incomplete");
    expect(await wishes()).toEqual(before);
    expect(await db().selectFrom("deletion_tombstones").select("id").execute()).toEqual([]);
    expect(JSON.stringify(done)).not.toContain(dir);
  });

  it("holds a healthy sibling without creating a recycle intent", async () => {
    expect(runtime.integrityRepairs.classes()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: findingClass })])
    );
    await expect(
      runtime.integrityRepairs.createPlan(
        findingClass,
        { partId: healthy.partId, fileAssetId: healthy.assetId },
        actor,
        scope,
        randomUUID()
      )
    ).rejects.toThrow();
    expect(await readFile(healthy.file, "utf8")).toBe("owned healthy Audiobook part");
    expect(await db().selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    expect(await db().selectFrom("file_operations").selectAll().execute()).toEqual([]);
  });
  it("binds an Audiobook deletion witness to exactly one current part, representation and edition", async () => {
    const {
      parseDeletionTargetWitness,
      assertDeletionTargetCurrent,
      deletionTargetResourceRef,
      hasOtherDeletionTargetReferences,
    } = await import("../../../packages/storage/src/deletion-target.js");
    const witness = parseDeletionTargetWitness({
      kind: "audiobook-part",
      editionId,
      representationId,
      partId: broken.partId,
      fileAssetId: broken.assetId,
    });
    expect(Object.isFrozen(witness)).toBe(true);
    expect(deletionTargetResourceRef(witness)).toBe(`audiobook-edition:${editionId}`);
    await expect(assertDeletionTargetCurrent(db(), witness)).resolves.toBeUndefined();
    expect(await hasOtherDeletionTargetReferences(db(), witness)).toBe(false);
    for (const changed of [
      { ...witness, editionId: randomUUID() },
      { ...witness, representationId: randomUUID() },
      { ...witness, partId: healthy.partId },
      { ...witness, fileAssetId: healthy.assetId },
    ]) {
      await expect(
        assertDeletionTargetCurrent(db(), parseDeletionTargetWitness(changed))
      ).rejects.toThrow();
    }
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
    expect(await db().selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("does not exclude another Audiobook part from canonical ownership", async () => {
    const { parseDeletionTargetWitness, hasOtherDeletionTargetReferences } =
      await import("../../../packages/storage/src/deletion-target.js");
    const witness = parseDeletionTargetWitness({
      kind: "audiobook-part",
      editionId,
      representationId,
      partId: broken.partId,
      fileAssetId: broken.assetId,
    });
    await db()
      .updateTable("audiobook_parts")
      .set({ file_asset_id: broken.assetId })
      .where("id", "=", healthy.partId)
      .execute();
    expect(await hasOtherDeletionTargetReferences(db(), witness)).toBe(true);
    await expect(
      runtime.integrityRepairs.createPlan(findingClass, target(), actor, scope, randomUUID())
    ).rejects.toThrow();
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
    expect(await db().selectFrom("recycle_items").select("id").execute()).toEqual([]);
  });

  it("refuses malformed or broadened Audiobook deletion witnesses", async () => {
    const { parseDeletionTargetWitness } =
      await import("../../../packages/storage/src/deletion-target.js");
    const exact = {
      kind: "audiobook-part",
      editionId,
      representationId,
      partId: broken.partId,
      fileAssetId: broken.assetId,
    };
    for (const input of [
      { ...exact, partId: "" },
      { ...exact, representationId: undefined },
      { ...exact, editionId: undefined },
      { ...exact, fileAssetId: Buffer.from("binary") },
      { ...exact, allParts: true },
      { ...exact, path: broken.file },
    ])
      expect(() => parseDeletionTargetWitness(input)).toThrow();
  });

  async function review() {
    return runtime.integrityRepairs.createPlan(findingClass, target(), actor, scope, randomUUID());
  }
  async function execute(plan: Awaited<ReturnType<typeof review>>) {
    const queued = await runtime.integrityRepairs.execute(
      plan.plan.id,
      plan.token,
      actor,
      scope,
      randomUUID()
    );
    await runtime.engine.start();
    await expect
      .poll(async () => (await runtime.engine.get(queued.jobId))?.status, { timeout: 5000 })
      .toMatch(/succeeded|failed/);
    return runtime.integrityRepairs.getPlan(plan.plan.id, scope);
  }
  it.each(["chapter", "narrator", "lifecycle"])(
    "refuses reviewed %s drift before recycling",
    async (change) => {
      const plan = await review();
      if (change === "chapter")
        await db()
          .updateTable("audiobook_chapters")
          .set({ title: "Changed chapter wish" })
          .where("edition_identity_id", "=", editionId)
          .execute();
      if (change === "narrator")
        await db()
          .updateTable("audiobook_narrators")
          .set({ name: "Changed narrator" })
          .where("edition_identity_id", "=", editionId)
          .execute();
      if (change === "lifecycle")
        await db()
          .updateTable("audiobook_representations")
          .set({ status: "incomplete" })
          .where("id", "=", representationId)
          .execute();
      await expect(execute(plan)).rejects.toThrow();
      expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
      expect(await db().selectFrom("recycle_items").select("id").execute()).toEqual([]);
    }
  );
  it("checks fresh administrator authority at the source-consuming move", async () => {
    const plan = await review();
    const native = runtime.recycleBin.recycleFileReviewedFenced!.bind(runtime.recycleBin);
    let called = false;
    vi.spyOn(runtime.recycleBin, "recycleFileReviewedFenced").mockImplementation(
      async (file, reason, reviewed, fence) => {
        called = true;
        await db().updateTable("users").set({ role: "user" }).where("id", "=", actor).execute();
        return native(file, reason, reviewed, fence);
      }
    );
    const result = await execute(plan);
    expect(called).toBe(true);
    expect(result.status).not.toBe("completed");
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
    expect(await readFile(healthy.file, "utf8")).toBe("owned healthy Audiobook part");
    expect(await db().selectFrom("recycle_items").select("id").execute()).toEqual([]);
  });
  it("holds byte effects in Observe", async () => {
    await runtime.mode.setObserve(true);
    const plan = await review();
    await expect(execute(plan)).rejects.toThrow();
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
    expect(await db().selectFrom("file_operations").select("id").execute()).toEqual([]);
  });
  it.each(["recycle-audiobook-corruption", "reopen-audiobook-part"])(
    "recovers a crash after %s without a second byte effect",
    async (crashStep) => {
      const engine = new JobEngine(db(), { pollMs: 10, leaseMs: 60000 });
      try {
        const executor = new IntegrityRepairExecutor({
          db: db(),
          enqueue: (type, payload, options) => engine.enqueue(type, payload, options),
          jobStatus: async (id) => (await engine.get(id))?.status ?? null,
          appendEvent: async () => {},
          authorize: async (connection, op) =>
            (await runtime.authorizeDatabaseMutation(connection, op)) !== null,
        });
        const definition = audiobookCorruptionRepair({
          roots: () => runtime.workbench.roots(),
          recycler: runtime.recycleBin,
          authorize: async (connection, op) =>
            (await runtime.authorizeDatabaseMutation(connection, op)) !== null,
          allowsDestructive: async () => (await runtime.mode.semantics()).allowsDestructive,
        });
        let crash = true;
        executor.register({
          ...definition,
          execute: async (context) => {
            const result = await definition.execute(context);
            if (crash && context.step.kind === crashStep) {
              crash = false;
              throw new Error("fixture crash after exact durable transition");
            }
            return result;
          },
        });
        engine.registerHandler("integrity.repair-execute", (context) => executor.run(context));
        const plan = await executor.createPlan(findingClass, target(), actor, scope, randomUUID());
        const first = await executor.execute(plan.plan.id, plan.token, actor, scope, randomUUID());
        await engine.start();
        await expect
          .poll(async () => (await engine.get(first.jobId))?.status, { timeout: 30_000 })
          .toBe("succeeded");
        expect((await executor.getPlan(plan.plan.id, scope)).status).toBe("failed");
        const resumed = await executor.execute(plan.plan.id, null, actor, scope, randomUUID());
        await expect
          .poll(async () => (await engine.get(resumed.jobId))?.status, { timeout: 30_000 })
          .toBe("succeeded");
        expect((await executor.getPlan(plan.plan.id, scope)).status).toBe("completed");
        expect(await db().selectFrom("recycle_items").select("id").execute()).toHaveLength(1);
        expect(await db().selectFrom("file_operations").select("id").execute()).toHaveLength(1);
        const receipt = await db()
          .selectFrom("integrity_audiobook_repairs")
          .selectAll()
          .executeTakeFirstOrThrow();
        expect(receipt.gap_completed_at).not.toBeNull();
        expect(receipt.gap_representation_updated_at).not.toBeNull();
        expect(await readFile(healthy.file, "utf8")).toBe("owned healthy Audiobook part");
        expect(
          await db()
            .selectFrom("audiobook_parts")
            .select(["status", "file_asset_id"])
            .where("id", "=", broken.partId)
            .executeTakeFirstOrThrow()
        ).toEqual({ status: "missing", file_asset_id: broken.assetId });
      } finally {
        await engine.stop();
      }
    }
  );
  it("discovers corruption beyond one hundred healthy parts", async () => {
    const template = await db()
      .selectFrom("audiobook_parts")
      .selectAll()
      .where("id", "=", healthy.partId)
      .executeTakeFirstOrThrow();
    for (let i = 0; i < 105; i++)
      await db()
        .insertInto("audiobook_parts")
        .values({
          ...template,
          id: "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
          part_number: 10 + i,
        })
        .execute();
    expect(await runtime.integrityRepairs.findings(findingClass, scope)).toEqual(
      expect.arrayContaining([expect.objectContaining({ target: target() })])
    );
    expect(await db().selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("refuses an unfenced recycler without falling back to its ordinary effect", async () => {
    const plan = await review();
    const normal = vi.spyOn(runtime.recycleBin, "recycleFile");
    const fenced = runtime.recycleBin.recycleFileReviewedFenced;
    Object.defineProperty(runtime.recycleBin, "recycleFileReviewedFenced", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect((await execute(plan)).status).not.toBe("completed");
      expect(normal).not.toHaveBeenCalled();
      expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
      expect(await db().selectFrom("recycle_items").select("id").execute()).toEqual([]);
    } finally {
      Object.defineProperty(runtime.recycleBin, "recycleFileReviewedFenced", {
        value: fenced,
        configurable: true,
        writable: true,
      });
    }
  });
  it("honors actual cancellation at the final source-consuming fence", async () => {
    const plan = await review();
    const original = runtime.recycleBin.recycleFileReviewedFenced!.bind(runtime.recycleBin);
    let reached = false;
    vi.spyOn(runtime.recycleBin, "recycleFileReviewedFenced").mockImplementation(
      async (...args) => {
        reached = true;
        const own = await db()
          .selectFrom("integrity_repair_plans")
          .select("job_id")
          .where("id", "=", plan.plan.id)
          .executeTakeFirstOrThrow();
        await runtime.engine.requestCancel(own.job_id!);
        return original(...args);
      }
    );
    const queued = await runtime.integrityRepairs.execute(
      plan.plan.id,
      plan.token,
      actor,
      scope,
      randomUUID()
    );
    await runtime.engine.start();
    await expect
      .poll(async () => (await runtime.engine.get(queued.jobId))?.status, { timeout: 5000 })
      .toMatch(/cancelled|failed|succeeded/);
    expect(reached).toBe(true);
    expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
    expect(await db().selectFrom("recycle_items").select("id").execute()).toEqual([]);
  });
  it.each(["readonly", "foreign"] as const)(
    "holds a newly nested %s root at the actual source fence",
    async (kind) => {
      const plan = await review();
      const original = runtime.recycleBin.recycleFileReviewedFenced!.bind(runtime.recycleBin);
      const roots = runtime.workbench.roots.bind(runtime.workbench);
      let reached = false;
      vi.spyOn(runtime.recycleBin, "recycleFileReviewedFenced").mockImplementation(
        async (...args) => {
          reached = true;
          vi.spyOn(runtime.workbench, "roots").mockImplementation(() => [
            ...roots(),
            {
              id: "late-nested",
              kind: "library",
              domain: kind === "foreign" ? "movie" : "audiobook",
              path: path.dirname(broken.file),
              writable: kind === "foreign",
            },
          ]);
          return original(...args);
        }
      );
      expect((await execute(plan)).status).not.toBe("completed");
      expect(reached).toBe(true);
      expect(await readFile(broken.file, "utf8")).toBe("owned corrupt Audiobook part");
      expect(await db().selectFrom("recycle_items").select("id").execute()).toEqual([]);
    }
  );
  it.skipIf(process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE !== "1")(
    "repairs actual native AAC corruption in one misleadingly named Audiobook part and holds native healthy audio",
    async () => {
      const executeNative = promisify(execFile);
      const native = path.join(dir, "owned-native.aac");
      await executeNative(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-n",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2",
          "-c:a",
          "aac",
          "-b:a",
          "96k",
          "-f",
          "adts",
          native,
        ],
        { timeout: 30000 }
      );
      const bytes = await readFile(native);
      expect(bytes.length).toBeLessThan(2 * 1024 * 1024);
      const packets = JSON.parse(
        (
          await executeNative("ffprobe", ["-v", "error", "-show_packets", "-of", "json", native], {
            timeout: 30000,
          })
        ).stdout
      ).packets as { pos: string; size: string }[];
      expect(packets.length).toBeGreaterThan(2);
      const corrupt = Buffer.from(bytes);
      // Keep ADTS headers/probe identity intact, but invalidate every raw AAC payload.
      // FFmpeg 6.1's integer error-rate division only attests exit 69 when all frames fail.
      for (const packet of packets) {
        const position = Number(packet.pos), size = Number(packet.size);
        expect(Number.isSafeInteger(position) && position >= 0).toBe(true);
        expect(position + size).toBeLessThanOrEqual(bytes.length);
        expect(bytes[position]).toBe(0xff);
        expect(bytes[position + 1]! & 0xf0).toBe(0xf0);
        const headerBytes = (bytes[position + 1]! & 1) === 1 ? 7 : 9;
        expect(size).toBeGreaterThan(headerBytes);
        corrupt.fill(0, position + headerBytes, position + size);
      }
      const corruptProof = path.join(dir, "native-corrupt-proof.aac");
      await writeFile(corruptProof, corrupt);
      await expect(executeNative("ffmpeg", ["-nostdin", "-v", "error", "-max_error_rate", "0", "-err_detect", "crccheck+explode", "-i", corruptProof, "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"], { timeout: 30_000 })).rejects.toMatchObject({ code: 69 });
      for (const [fixture, content] of [
        [broken, corrupt],
        [healthy, bytes],
      ] as const) {
        await writeFile(fixture.file, content);
        const asset = await new FileAssetRepository(db()).upsertByPath({
          path: fixture.file,
          ...(await statIdentity(fixture.file)),
        });
        expect(asset.id).toBe(fixture.assetId);
        // Use the production native decoder/protection/fingerprint runners, with no injected process outcomes.
        const captured = await captureDurableMediaIntegrityEvidence(fixture.file, {
          hasAudio: true,
        });
        expect(captured.record).toBeTruthy();
        if (fixture === broken)
          expect(captured.record!.evidence).toMatchObject({
            status: "corrupt",
            corruptionChecked: true,
            contentProtection: "clear",
            verifiedAudio: { container: "aac", codec: "aac" },
            corruptionOutcome: "ffmpeg-frame-errors-v1",
          });
        else {
          expect(captured.record!.evidence).toMatchObject({
            status: "healthy",
            corruptionChecked: true,
          });
          const probed = JSON.parse(
            (
              await executeNative(
                "ffprobe",
                [
                  "-v",
                  "error",
                  "-show_entries",
                  "stream=codec_name,codec_type",
                  "-of",
                  "json",
                  fixture.file,
                ],
                { timeout: 30000 }
              )
            ).stdout
          );
          expect(probed.streams).toEqual([{ codec_name: "aac", codec_type: "audio" }]);
        }
        await db()
          .updateTable("file_assets")
          .set({ media_info: JSON.stringify({ integrity: captured.record }) })
          .where("id", "=", fixture.assetId)
          .execute();
      }
      const before = await wishes();
      const sibling = await db()
        .selectFrom("audiobook_parts")
        .selectAll()
        .where("id", "=", healthy.partId)
        .executeTakeFirstOrThrow();
      await expect(
        runtime.integrityRepairs.dryRun(
          findingClass,
          { partId: healthy.partId, fileAssetId: healthy.assetId },
          actor,
          scope
        )
      ).rejects.toThrow();
      expect(await db().selectFrom("file_operations").select("id").execute()).toEqual([]);
      const preview = await runtime.integrityRepairs.dryRun(findingClass, target(), actor, scope);
      expect(preview.steps.map((step) => step.kind)).toEqual([
        "recycle-audiobook-corruption",
        "reopen-audiobook-part",
      ]);
      const done = await execute(await review());
      expect(done.status).toBe("completed");
      expect(done.steps.map((step) => step.status)).toEqual(["done", "done"]);
      await expect(readFile(broken.file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(healthy.file)).toEqual(bytes);
      const recycled = await db().selectFrom("recycle_items").selectAll().execute();
      expect(recycled).toHaveLength(1);
      expect(await readFile(recycled[0]!.recycle_path)).toEqual(corrupt);
      expect(
        await db()
          .selectFrom("audiobook_parts")
          .selectAll()
          .where("id", "=", healthy.partId)
          .executeTakeFirstOrThrow()
      ).toEqual(sibling);
      expect(
        await db()
          .selectFrom("audiobook_parts")
          .select(["status", "file_asset_id"])
          .where("id", "=", broken.partId)
          .executeTakeFirstOrThrow()
      ).toEqual({ status: "missing", file_asset_id: broken.assetId });
      expect(
        (
          await db()
            .selectFrom("audiobook_representations")
            .select("status")
            .where("id", "=", representationId)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("incomplete");
      expect(await wishes()).toEqual(before);
      expect(await db().selectFrom("file_operations").select(["kind", "state"]).execute()).toEqual([
        { kind: "recycle", state: "done" },
      ]);
      expect(
        (await db().selectFrom("import_plans").select("status").executeTakeFirstOrThrow()).status
      ).toBe("completed");
      const receipt = await db()
        .selectFrom("integrity_audiobook_repairs")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(receipt.gap_completed_at).not.toBeNull();
      expect(await db().selectFrom("deletion_tombstones").select("id").execute()).toEqual([]);
      expect(JSON.stringify(done)).not.toContain(dir);
    }
  );
});
