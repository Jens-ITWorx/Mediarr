import { randomUUID } from "node:crypto";
import { link, mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { EventLog, JobEngine, ResourceGovernor, type JobContext } from "@mediarr/jobs";
import { loadConfig } from "@mediarr/config";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  RemotePathMapper,
  importOperationsForPlan,
  partialPathFor,
  probeDirectory,
  type ImportPlan,
} from "@mediarr/storage";
import { SoulseekMusicImport, captureMusicImportBinding, readMusicQualityPolicy } from "@mediarr/soulseek";
import {
  reviewMusicImportContinuation,
  enqueueMusicImportContinuation,
  continueMusicImport,
  type MusicContinuationRuntime,
} from "./services/musicImportContinuation.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { readMusicRecoveryPage } from "./services/musicImportRecovery.js";

describe.each(await testDialects())("Music untouched continuation [$name]", ({ name, create }) => {
  let database: TestDbContext;
  let temp: string;
  let source: string;
  let actorUserId: string;
  let transferId: string;
  let planId: string;
  let runtime: MusicContinuationRuntime;
  let active: ReturnType<typeof vi.fn>;
  const grant = () => mintTestCapability("DB_MUTATE", "fixture.continue");
  beforeEach(async () => {
    database = await create();
    const db = database.handle.db;
    temp = await mkdtemp(path.join(tmpdir(), "music-continue-"));
    const downloads = path.join(temp, "downloads");
    const root = path.join(temp, "library");
    await mkdir(path.join(downloads, "batch"), { recursive: true });
    source = path.join(downloads, "batch", "01 First.flac");
    await writeFile(source, "fixture bytes");
    actorUserId = randomUUID();
    const now = new Date().toISOString();
    await db
      .insertInto("users")
      .values({
        id: actorUserId,
        username: actorUserId,
        password_hash: "unused",
        role: "admin",
        created_at: now,
        updated_at: now,
        disabled_at: null,
      })
      .execute();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Fixture artist" });
    const { albumId } = await music.addAlbum(artist, {
      title: "Fixture album",
      tracks: [{ disc: 1, track: 1, title: "First", durationSeconds: 60 }],
    });
    const binding = await captureMusicImportBinding(db, albumId);
    const qualityPolicy = await readMusicQualityPolicy(db, binding);
    transferId = randomUUID();
    await db
      .insertInto("soulseek_transfers")
      .values({
        id: transferId,
        album_identity_id: albumId,
        resource_ref: `album:${albumId}`,
        snapshot_id: null,
        username: "private-peer",
        candidate: JSON.stringify({
          version: 2,
          candidate: { username: "private-peer", files: [] },
          batchId: randomUUID(),
          destination: "batch",
          binding,
          qualityPolicy,
          policy: { requireLossless: true, preserveSource: false, allowUpgrade: false },
        }),
        state: "needs_review",
        completed_path: "batch",
        error: "fixture",
        correlation_id: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const mapper = new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]);
    const importer = new SoulseekMusicImport(db, {
      musicLibraryRoot: root,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: mapper,
      authorizeMutate: grant,
      authorizeWrite: async () => null,
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "flac", duration: "60" },
          streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
        }),
    });
    await importer.importAlbumTransfer({
      transferId,
      albumIdentityId: albumId,
      resourceRef: `album:${albumId}`,
      completedPath: "batch",
      binding,
      qualityPolicy,
      policy: { requireLossless: true },
    });
    planId = (
      await db.selectFrom("music_import_fulfillments").select("plan_id").executeTakeFirstOrThrow()
    ).plan_id;
    runtime = {
      authorizeDatabaseMutation: vi.fn(grant),
      effectBroker: {
        authorize: vi.fn(async () => ({
          granted: true as const,
          capability: await mintTestCapability("FILESYSTEM_WRITE", "import.execute"),
          mode: "Normal",
        })),
      },
      soulseek: { musicLibraryRoot: root, importPathMapper: vi.fn(async () => mapper) },
      engine: new JobEngine(db),
      events: new EventLog(db),
    };
    active = vi.fn(async () => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await database.cleanup();
    await rm(temp, { recursive: true, force: true });
  });
  const input = () => ({ transferId, planId, actorUserId });
  const review = () => reviewMusicImportContinuation(database.handle.db, runtime, input());
  it("refuses physical continuation after stored quality policy changes", async () => {
    const before = await review();
    await new PolicyRepository(database.handle.db).setFields({ scopeType: "domain", scopeId: "music" }, { requireComplete: false });
    await expect(run(before.revision)).rejects.toThrow();
    expect(await readFile(source, "utf8")).toBe("fixture bytes");
    expect(await database.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
  });
  const run = (revision: string) =>
    continueMusicImport(database.handle.db, runtime, {
      payload: { ...input(), expectedRevision: revision },
      jobId: randomUUID(),
      correlationId: "fixture",
      assertActive: active,
      signal: new AbortController().signal,
      setPhase: vi.fn(),
      setProgress: vi.fn(),
      enqueueChild: vi.fn(),
    } as JobContext);

  async function originalStrategy(strategy: "copy" | "hardlink" | "reflink") {
    const db = database.handle.db;
    const row = await db.selectFrom("import_plans").select("plan").executeTakeFirstOrThrow();
    const plan = JSON.parse(row.plan) as ImportPlan;
    const file = plan.files[0]!;
    file.strategy = strategy;
    plan.preserveSource = true;
    plan.requiredBytes = strategy === "copy" ? file.sizeBytes : 0;
    plan.volumeReservations =
      strategy === "copy"
        ? [
            {
              deviceId: file.targetDevice,
              volumeRoot: plan.targetVolumeRoot,
              bytes: file.sizeBytes,
            },
          ]
        : [];
    const operations = importOperationsForPlan(plan);
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("import_plans")
        .set({ plan: JSON.stringify(plan), op_count: operations.length })
        .execute();
      await trx.deleteFrom("file_operations").where("plan_id", "=", planId).execute();
      for (const operation of operations)
        await trx
          .insertInto("file_operations")
          .values({ id: randomUUID(), ...operation })
          .execute();
    });
    return file;
  }

  it("reviews without writes, then executes the original plan and leaves the transfer held", async () => {
    const db = database.handle.db;
    const before = await db.selectFrom("import_plans").selectAll().execute();
    const result = await review();
    expect(result).toMatchObject({
      transferId,
      planId,
      eligible: true,
      fileName: "1-01 - First.flac",
      strategy: "move",
    });
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(result)).not.toContain(temp);
    expect(JSON.stringify(result)).not.toContain("private-peer");
    expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(before);
    const continued = await run(result.revision!).catch(async (error: unknown) => {
      throw new Error(
        JSON.stringify({
          journal: await db.selectFrom("import_plans").select(["status", "error"]).execute(),
          steps: await db
            .selectFrom("file_operations")
            .select(["step_index", "state", "error"])
            .execute(),
        }),
        { cause: error }
      );
    });
    expect(continued).toMatchObject({
      transferId,
      planId,
      status: "completed",
      transferState: "needs_review",
    });
    const asset = await db.selectFrom("file_assets").selectAll().executeTakeFirstOrThrow();
    expect(await readFile(asset.path, "utf8")).toBe("fixture bytes");
    await expect(readFile(source)).rejects.toThrow();
    expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
    expect(
      await db
        .selectFrom("music_import_fulfillments")
        .select(["status", "execution_token"])
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "completed", execution_token: null });
    expect(
      (await db.selectFrom("soulseek_transfers").select("state").executeTakeFirstOrThrow()).state
    ).toBe("needs_review");
    expect(
      await db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.import.continued")
        .execute()
    ).toHaveLength(1);
    await expect(run(result.revision!)).rejects.toThrow();
  });

  it("lists the recorded unstarted plan without treating absent receipts as recovery authority", async () => {
    const page = await readMusicRecoveryPage(database.handle.db, runtime.soulseek.musicLibraryRoot,
      transferId, { offset: 0, limit: 25 });
    expect(page.plans[0]).toMatchObject({ planId, trackTitle: "First", fileName: "1-01 - First.flac",
      journalStatus: "failed", status: "pending", recoverable: false, revision: null });
    expect(JSON.stringify(page)).not.toContain(temp);
    expect(JSON.stringify(page)).not.toContain("private-peer");
  });

  for (const drift of [
    "bytes",
    "edition",
    "operation",
    "started",
    "owner",
    "actor",
    "mode",
    "mapping",
    "target",
  ] as const) {
    it(`rejects ${drift} drift before original source effects`, async () => {
      const token = (await review()).revision!;
      const db = database.handle.db;
      if (drift === "bytes") await writeFile(source, "CHANGED bytes");
      if (drift === "edition") await db.updateTable("tracks").set({ title: "Changed" }).execute();
      if (drift === "operation")
        await db
          .updateTable("file_operations")
          .set({ target_path: path.join(temp, "evil") })
          .execute();
      if (drift === "started")
        await db.updateTable("file_operations").set({ attempt: 1 }).execute();
      if (drift === "owner")
        await db
          .updateTable("music_import_fulfillments")
          .set({ execution_token: "old", execution_owner: "old", execution_phase: "physical" })
          .execute();
      if (drift === "actor") await db.updateTable("users").set({ role: "user" }).execute();
      if (drift === "mode") runtime.authorizeDatabaseMutation = async () => null;
      if (drift === "mapping") runtime.soulseek.importPathMapper = async () => null;
      if (drift === "target") {
        const row = await db
          .selectFrom("music_import_fulfillments")
          .select("payload")
          .executeTakeFirstOrThrow();
        const target = (JSON.parse(row.payload) as { fulfillment: { file: string } }).fulfillment
          .file;
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, "existing target");
      }
      await expect(run(token)).rejects.toThrow();
      expect(await readFile(source, "utf8")).toBe(
        drift === "bytes" ? "CHANGED bytes" : "fixture bytes"
      );
      expect(await db.selectFrom("file_assets").select("id").execute()).toHaveLength(0);
    });
  }

  it("queues only one immutable job for an exact reviewed plan", async () => {
    const token = (await review()).revision!;
    const request = { ...input(), expectedRevision: token, correlationId: "request" };
    const first = await enqueueMusicImportContinuation(database.handle.db, runtime, request);
    const second = await enqueueMusicImportContinuation(database.handle.db, runtime, request);
    expect(first.jobId).toBe(second.jobId);
    const jobs = await database.handle.db.selectFrom("jobs").selectAll().execute();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ type: "music.import-continue", max_attempts: 1 });
    expect(await readFile(source, "utf8")).toBe("fixture bytes");
  });

  it("executes through the real resource-governed job engine with current transaction authority", async () => {
    const db = database.handle.db;
    const governor = new ResourceGovernor(
      db,
      { global: { maxConcurrent: 1, reservedInteractive: 0 } },
      60_000,
      name
    );
    const engine = new JobEngine(db, { governor, leaseMs: 60_000, pollMs: 10 });
    runtime.engine = engine;
    engine.registerHandler("music.import-continue", (job) => continueMusicImport(db, runtime, job));
    const token = (await review()).revision;
    const queued = await enqueueMusicImportContinuation(db, runtime, {
      ...input(),
      expectedRevision: token,
      correlationId: "real-engine",
    });
    try {
      await engine.start();
      await vi.waitFor(
        async () => {
          const row = await db
            .selectFrom("jobs")
            .select(["status", "error"])
            .where("id", "=", queued.jobId)
            .executeTakeFirstOrThrow();
          expect(row, row.error ?? "job pending").toMatchObject({ status: "succeeded" });
        },
        { timeout: 15_000, interval: 50 }
      );
      const lease = await db
        .selectFrom("resource_leases")
        .selectAll()
        .where("job_id", "=", queued.jobId)
        .executeTakeFirstOrThrow();
      expect(lease).toMatchObject({ workload: "import", resource_class: "disk" });
      expect(lease.released_at).not.toBeNull();
      const intent = await db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(intent).toMatchObject({ status: "completed", execution_token: null });
    } finally {
      await engine.stop();
    }
  });

  for (const column of ["execution_token", "execution_owner"] as const) {
    it(`rejects oversized ${column} before hydrating the intent`, async () => {
      const db = database.handle.db;
      const oversized = "x".repeat(257);
      await db
        .updateTable("music_import_fulfillments")
        .set({ [column]: oversized })
        .execute();
      let hydrated = false;
      const observed = db.withPlugin({
        transformQuery({ node }) {
          return node;
        },
        async transformResult({ result }) {
          hydrated ||= result.rows.some(
            (row) => (row as Record<string, unknown>)[column] === oversized
          );
          return result;
        },
      });
      await expect(reviewMusicImportContinuation(observed, runtime, input())).rejects.toThrow();
      expect(hydrated).toBe(false);
    });
  }

  it("requires actual job execution authority", async () => {
    const token = (await review()).revision!;
    active.mockRejectedValue(new Error("expired execution"));
    await expect(run(token)).rejects.toThrow();
    expect(await readFile(source, "utf8")).toBe("fixture bytes");
  });

  for (const strategy of ["copy", "hardlink", "reflink"] as const) {
    it(`continues a supported original ${strategy} journal without changing strategy or consuming its source`, async () => {
      const db = database.handle.db;
      const file = await originalStrategy(strategy);
      const checked = await review();
      expect(checked.strategy).toBe(strategy);
      if (strategy === "reflink" && !(await probeDirectory(temp)).supportsReflink) {
        await expect(run(checked.revision)).rejects.toThrow();
        expect(await readFile(source, "utf8")).toBe("fixture bytes");
        expect(await db.selectFrom("file_assets").select("id").execute()).toHaveLength(0);
        expect(
          (
            JSON.parse(
              (await db.selectFrom("import_plans").select("plan").executeTakeFirstOrThrow()).plan
            ) as ImportPlan
          ).files[0]!.strategy
        ).toBe("reflink");
        return;
      }
      expect(await run(checked.revision)).toMatchObject({ status: "completed" });
      expect(await readFile(source, "utf8")).toBe("fixture bytes");
      expect(await readFile(file.targetPath, "utf8")).toBe("fixture bytes");
    });
  }

  it("rejects source ownership drift after claim when the original plan omitted its link count", async () => {
    const token = (await review()).revision;
    const db = database.handle.db;
    const authorize = runtime.effectBroker.authorize;
    let changed = false;
    runtime.effectBroker.authorize = async (...args) => {
      const intent = await db
        .selectFrom("music_import_fulfillments")
        .select("execution_token")
        .executeTakeFirstOrThrow();
      if (intent.execution_token && !changed) {
        changed = true;
        await link(source, path.join(temp, "new-source-alias.flac"));
      }
      return authorize(...args);
    };
    await expect(run(token)).rejects.toThrow();
    expect(changed).toBe(true);
    expect(await readFile(source, "utf8")).toBe("fixture bytes");
    expect(await db.selectFrom("file_assets").select("id").execute()).toHaveLength(0);
  });

  for (const artifact of ["partial", "final", "late-final", "replaced-partial"] as const) {
    it(`preserves an unreviewed ${artifact} that appears after execution claim`, async () => {
      const db = database.handle.db;
      const file = await originalStrategy("copy");
      const token = (await review()).revision;
      const partial = partialPathFor(file.targetPath);
      const sentinel = artifact === "partial" ? "unrelated partial" : "fixture bytes";
      const injected =
        artifact === "partial" || artifact === "replaced-partial" ? partial : file.targetPath;
      const authorize = runtime.effectBroker.authorize;
      let changed = false;
      runtime.effectBroker.authorize = async (...args) => {
        const claimed = await db
          .selectFrom("music_import_fulfillments")
          .select("execution_token")
          .executeTakeFirstOrThrow();
        const copy = await db
          .selectFrom("file_operations")
          .select("state")
          .where("kind", "=", "copy")
          .executeTakeFirstOrThrow();
        const late = artifact === "late-final" || artifact === "replaced-partial";
        if (claimed.execution_token && !changed && (!late || copy.state === "done")) {
          changed = true;
          await mkdir(path.dirname(file.targetPath), { recursive: true });
          if (artifact === "replaced-partial")
            await rename(partial, path.join(temp, "original-partial"));
          await writeFile(injected, sentinel);
        }
        return authorize(...args);
      };
      await expect(run(token)).rejects.toThrow();
      expect(changed).toBe(true);
      expect(await readFile(injected, "utf8")).toBe(sentinel);
      expect(await readFile(source, "utf8")).toBe("fixture bytes");
      expect(await db.selectFrom("file_assets").select("id").execute()).toHaveLength(0);
    });
  }

  it("requires the frozen target volume root to still contain the original target", async () => {
    const db = database.handle.db;
    const row = await db.selectFrom("import_plans").select("plan").executeTakeFirstOrThrow();
    const plan = JSON.parse(row.plan);
    plan.targetVolumeRoot = path.dirname(source);
    await db
      .updateTable("import_plans")
      .set({ plan: JSON.stringify(plan) })
      .execute();
    await expect(review()).rejects.toThrow();
    expect(await readFile(source, "utf8")).toBe("fixture bytes");
  });

  it("keeps a claim when execution authority expires after journal execution starts", async () => {
    const token = (await review()).revision!;
    active.mockImplementation(async (trx) => {
      if (
        trx &&
        (await trx.selectFrom("import_plans").select("status").executeTakeFirstOrThrow()).status ===
          "executing"
      )
        throw new Error("expired job");
    });
    await expect(run(token)).rejects.toThrow();
    const intent = await database.handle.db
      .selectFrom("music_import_fulfillments")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(intent.execution_token).not.toBeNull();
    active.mockResolvedValue(undefined);
    await expect(review()).rejects.toThrow();
    expect(await readFile(source, "utf8")).toBe("fixture bytes");
  });

  it("uses strict authenticated routes and current mode before queueing", async () => {
    const db = database.handle.db;
    await db.deleteFrom("users").execute();
    const real = createRuntime(db, { dataDir: temp });
    vi.spyOn(real.soulseek, "musicLibraryRoot", "get").mockReturnValue(
      runtime.soulseek.musicLibraryRoot
    );
    vi.spyOn(real.soulseek, "importPathMapper").mockImplementation(
      runtime.soulseek.importPathMapper
    );
    const app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: temp,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: database.handle,
      runtime: real,
      webDistDir: path.join(temp, "none"),
    });
    try {
      await app.ready();
      const url = `/api/v1/music/transfers/${transferId}/import-fulfillments/${planId}`;
      expect(
        (await app.inject({ method: "GET", url: `${url}/continuation-review` })).statusCode
      ).toBe(401);
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const headers = {
        cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`,
      };
      const permission = vi.spyOn(real, "authorizeDatabaseMutation").mockImplementation(grant);
      vi.spyOn(real.effectBroker, "authorize").mockImplementation(runtime.effectBroker.authorize);
      const checked = await app.inject({
        method: "GET",
        url: `${url}/continuation-review`,
        headers,
      });
      expect(checked.statusCode).toBe(200);
      const token = checked.json().revision as string;
      const post = (payload: object) =>
        app.inject({ method: "POST", url: `${url}/continue`, headers, payload });
      expect((await post({})).statusCode).toBe(400);
      expect((await post({ expectedRevision: token, source: source })).statusCode).toBe(400);
      expect((await post({ expectedRevision: "0".repeat(64) })).statusCode).toBe(409);
      await db.updateTable("users").set({ role: "user" }).execute();
      expect((await post({ expectedRevision: token })).statusCode).toBe(403);
      expect(
        (await app.inject({ method: "GET", url: `${url}/continuation-review`, headers })).statusCode
      ).toBe(403);
      await db.updateTable("users").set({ role: "admin" }).execute();
      permission.mockResolvedValue(null);
      expect((await post({ expectedRevision: token })).statusCode).toBe(503);
      permission.mockImplementation(grant);
      const accepted = await post({ expectedRevision: token });
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toMatchObject({ transferId, planId, status: "queued" });
      expect(await readFile(source, "utf8")).toBe("fixture bytes");
    } finally {
      await real.stop();
      await app.close();
    }
  });
});
