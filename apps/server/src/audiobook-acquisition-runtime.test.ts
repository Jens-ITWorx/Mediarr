import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import AdmZip from "adm-zip";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import {
  AudiobookRepository,
  audiobookImportBinding,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, sql } from "@mediarr/database";
import { capabilityTable, type ClientJob } from "@mediarr/download-clients";
import { MovieRepository } from "@mediarr/domain";
import { ImportExecutor } from "@mediarr/storage";
import type { RawRelease } from "@mediarr/indexers";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
let runtime: ReturnType<typeof createRuntime>, app: Awaited<ReturnType<typeof buildApp>>;
let dir: string, ref: string, cookie: string, authorId: string;
let releases: RawRelease[], clientJobs: ClientJob[], adds: number, probes: number;
function targetEditionId(): string {
  const id =
    /^audiobook-edition:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.exec(
      ref
    )?.[1];
  if (!id) throw new Error("Runtime fixture requires a canonical Audiobook Edition");
  return id;
}
let beforeIndexerSearch: (() => Promise<void>) | null;

function createFixtureRuntime(db: Parameters<typeof createRuntime>[0], mediaRootsReadOnly = false) {
  return createRuntime(db, {
    dataDir: dir,
    appConfig: { allowPrivateHosts: [], mediaRootsReadOnly },
    pollMs: 20,
    testIndexerClient: {
      fetchCapabilities: async () => ({
        search: { available: true, params: ["q"] },
        bookSearch: { available: true, params: ["q"] },
        tvSearch: { available: false, params: [] },
        movieSearch: { available: false, params: [] },
        musicSearch: { available: false, params: [] },
        categories: [3030],
      }),
      search: async () => {
        await beforeIndexerSearch?.();
        return releases;
      },
    },
    testDownloadAdapter: {
      kind: "audio-runtime-fixture",
      capabilities: capabilityTable("torrent", { reportsOutputPath: true }),
      testConnection: async () => ({ ok: true }),
      add: async () => {
        adds++;
        return { externalId: "audio-runtime-download" };
      },
      getJobs: async () => clientJobs,
    },
    audiobookProbeRunner: async () => {
      probes++;
      return JSON.stringify({
        format: {
          format_name: "mov,mp4,m4a",
          duration: "60",
          bit_rate: "128000",
          tags: { track: "1" },
        },
        streams: [
          { codec_type: "audio", codec_name: "aac", channels: 2, duration: "60", tags: {} },
        ],
        chapters: [],
      });
    },
  });
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-audio-acquisition-runtime-"));
  const db = ctx.handle.db;
  releases = [];
  clientJobs = [];
  adds = 0;
  probes = 0;
  beforeIndexerSearch = null;
  runtime = createFixtureRuntime(db);
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "fatal" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  await app.ready();
  await ensureDefaultPolicies(db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "synthetic-acquisition-runtime-only" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  const normal = await app.inject({
    method: "PUT",
    url: "/api/v1/operations/observe",
    headers: { cookie },
    payload: { enabled: false },
  });
  expect(normal.statusCode, normal.body).toBe(200);
  const profile = await db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
  await db
    .updateTable("quality_profiles")
    .set({
      audio_policy: JSON.stringify({
        version: 1,
        target: { version: 1, tier: "lossy", codec: "aac" },
      }),
    })
    .where("id", "=", profile.id)
    .execute();
  const repo = new AudiobookRepository(db);
  authorId = await repo.findOrCreateAuthor({ name: "Runtime Author" });
  const work = await repo.findOrCreateWork(authorId, { title: "Runtime Audio" });
  const edition = await repo.createEdition({ workIdentityId: work });
  ref = `audiobook-edition:${edition}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.stop();
  await app?.close();
  await ctx?.cleanup();
  if (dir) await rm(dir, { recursive: true, force: true });
});

it("wires original Audio intent to current runtime metadata authority and its own domain root", async () => {
  const witness = await runtime.orchestrator.captureAudiobookIntent(ref, true, async (trx) => {
    expect(trx.isTransaction).toBe(true);
  });
  expect(witness).not.toBeNull();
  expect(witness!.payload).toMatchObject({
    editionId: ref.split(":")[1],
    libraryRoot: path.join(dir, "media", "audiobooks"),
    manual: true,
    audioTarget: { version: 1, tier: "lossy", codec: "aac" },
  });
  expect(witness!.target.domain).toBe("audiobook");
  expect(await ctx.handle.db.selectFrom("grabs").select("id").execute()).toEqual([]);
});
it("does not mint an automatic intent for an unmonitored Audio family", async () => {
  await ctx.handle.db
    .updateTable("authors")
    .set({ monitored: 0 })
    .where("identity_id", "=", authorId)
    .execute();
  expect(await runtime.orchestrator.captureAudiobookIntent(ref, false, async () => {})).toBeNull();
  expect(
    await runtime.orchestrator.captureAudiobookIntent(ref, true, async () => {})
  ).not.toBeNull();
});
it("preserves the caller's current authorization refusal", async () => {
  const denied = new Error("synthetic current caller refusal");
  await expect(
    runtime.orchestrator.captureAudiobookIntent(ref, true, async () => {
      throw denied;
    })
  ).rejects.toBe(denied);
});
it("refuses an Audio witness when the real runtime enters Observe", async () => {
  const observe = await app.inject({
    method: "PUT",
    url: "/api/v1/operations/observe",
    headers: { cookie },
    payload: { enabled: true },
  });
  expect(observe.statusCode, observe.body).toBe(200);
  await expect(
    runtime.orchestrator.captureAudiobookIntent(ref, true, async () => {})
  ).rejects.toThrow();
  expect(await ctx.handle.db.selectFrom("grabs").select("id").execute()).toEqual([]);
});

it.each([
  "complete",
  "desired-default",
  "desired-subroot",
  "desired-subroot-recovery",
  "desired-stale",
  "automatic-hunt",
  "automatic-hunt-global",
  "single-file",
  "too-deep",
  "archive-retry",
  "archive-missing-stage",
  "archive-foreign-stage",
  "archive-corrupt-manifest",
  "archive-completion-refusal",
])(
  "dispatches and polls Audio through the real runtime job with original child: %s",
  async (scope) => {
    const db = ctx.handle.db,
      stamp = nowIso(),
      indexerId = randomUUID(),
      clientId = randomUUID();
    let selectedLibraryRoot = path.join(dir, "media", "audiobooks");
    let materialBinding: string | null = null;
    let desiredChangedAfterReview = false;
    if (
      scope === "desired-default" ||
      scope.startsWith("desired-subroot") ||
      scope === "desired-stale"
    ) {
      const before = await readAudiobookDesiredAssignment(db, targetEditionId());
      let rootFolderId: string | null = null;
      if (scope.startsWith("desired-subroot")) {
        rootFolderId = randomUUID();
        selectedLibraryRoot = path.join(dir, "media", "audiobooks", "Preferred");
        await mkdir(selectedLibraryRoot, { recursive: true });
        await db
          .insertInto("root_folders")
          .values({
            id: rootFolderId,
            domain: "audiobook",
            path: selectedLibraryRoot,
            label: "Approved runtime subroot",
            created_at: stamp,
          })
          .execute();
      }
      materialBinding = await audiobookImportBinding(db, targetEditionId(), 2);
      await saveAudiobookDesiredAssignment(
        db,
        targetEditionId(),
        {
          expectedRevision: before.revision,
          assignment: {
            qualityProfileId: null,
            rootFolderId,
            audioTarget: { version: 1, tier: "lossy", codec: "aac" },
          },
        },
        async () => {}
      );
    }
    const downloadRoot = path.join(dir, "downloads"),
      payloadRoot = path.join(downloadRoot, "payload");
    await mkdir(payloadRoot, { recursive: true });
    const archive = scope.startsWith("archive-");
    const source = path.join(payloadRoot, archive ? "release.zip" : "part-1.m4a");
    if (archive) {
      const zip = new AdmZip();
      zip.addFile("part-1.m4a", Buffer.from("Synthetic acquired AAC fixture"));
      zip.writeZip(source);
    } else await writeFile(source, "Synthetic acquired AAC fixture");
    const originalBytes = await readFile(source);
    if (scope === "too-deep") {
      const nested = path.join(
        payloadRoot,
        ...Array.from({ length: 7 }, (_, index) => `level-${index}`)
      );
      await mkdir(nested, { recursive: true });
      await writeFile(path.join(nested, "unreviewed.txt"), "Synthetic over-depth inventory");
    }
    await db
      .insertInto("indexers")
      .values({
        id: indexerId,
        name: "Runtime Audio indexer",
        protocol: "torznab",
        enabled: 1,
        priority: 0,
        url: "https://runtime-fixture.invalid",
        api_key: null,
        categories: "[3030]",
        definition_id: null,
        settings: "{}",
        request_delay_ms: null,
        rate_limit_per_hour: null,
        query_limit_per_day: null,
        grab_limit_per_day: null,
        minimum_seeders: null,
        seed_ratio: null,
        seed_time_minutes: null,
        pack_seed_time_minutes: null,
        proxy: null,
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    await db
      .insertInto("download_clients")
      .values({
        id: clientId,
        name: "Runtime Audio client",
        kind: "audio-runtime-fixture",
        enabled: 1,
        priority: 0,
        host: null,
        port: null,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: JSON.stringify({
          pathMappings: [{ remotePrefix: "/fixture-downloads", localPrefix: downloadRoot }],
        }),
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    releases = [
      {
        indexerId,
        indexerName: "Runtime Audio indexer",
        title: "Runtime Author Runtime Audio AAC",
        guid: randomUUID(),
        downloadUrl: null,
        magnetUrl: `magnet:?xt=urn:btih:${"a".repeat(40)}`,
        infohash: "a".repeat(40),
        sizeBytes: 123456,
        publishDate: stamp,
        seeders: 20,
        leechers: 0,
        protocol: "torrent",
        categories: [3030],
        flags: [],
      },
    ];
    let acquired;
    if (scope.startsWith("automatic-hunt")) {
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/hunt/campaigns",
        headers: { cookie },
        payload: {
          name: "Missing targets",
          type: "missing",
          domain: scope === "automatic-hunt-global" ? null : "audiobook",
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      const campaignId = created.json().id;
      // ledger #286: an Audio cutoff Hunt is supported; "upgrade" stays a Movie/Series campaign
      for (const type of ["upgrade"]) {
        const refused = await app.inject({
          method: "POST",
          url: "/api/v1/hunt/campaigns",
          headers: { cookie },
          payload: { name: "Unsupported Audio", type, domain: "audiobook" },
        });
        expect(refused.statusCode).toBe(400);
      }
      const preview = await runtime.hunt.preview(campaignId);
      expect(
        preview?.selected.map(({ resourceRef, cursorKey }) => ({ resourceRef, cursorKey }))
      ).toEqual([{ resourceRef: ref, cursorKey: `a:${ref.split(":")[1]}` }]);
      expect(adds).toBe(0);
      const result = await runtime.hunt.tick();
      expect(result.searched).toHaveLength(1);
      const grab = await db
        .selectFrom("grabs")
        .select("id")
        .where("resource_ref", "=", ref)
        .executeTakeFirstOrThrow();
      const intent = await db
        .selectFrom("audiobook_acquisition_intents")
        .select("payload")
        .where("grab_id", "=", grab.id)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(intent.payload).manual).toBe(false);
      acquired = { grabbed: true, grabId: grab.id, reason: null };
    } else {
      if (scope === "desired-stale") {
        const editionId = targetEditionId();
        const before = await readAudiobookDesiredAssignment(db, editionId);
        let changed = false;
        beforeIndexerSearch = async () => {
          if (changed) return;
          changed = true;
          desiredChangedAfterReview = true;
          await saveAudiobookDesiredAssignment(
            db,
            editionId,
            {
              expectedRevision: before.revision,
              assignment: {
                qualityProfileId: null,
                rootFolderId: before.assignment.rootFolderId,
                audioTarget: { version: 1, tier: "lossless", codec: "flac" },
              },
            },
            async () => {}
          );
        };
      }
      acquired = await runtime.orchestrator.acquireAudiobook(ref, {
        manual: true,
        authorize: async () => {},
      });
      if (scope === "desired-stale") {
        expect(desiredChangedAfterReview).toBe(true);
        expect(acquired.grabbed).toBe(false);
        expect(adds).toBe(0);
        expect(await db.selectFrom("grabs").select("id").execute()).toEqual([]);
        return;
      }
    }
    expect(acquired.grabbed, acquired.reason ?? "").toBe(true);
    expect(adds).toBe(1);
    clientJobs = [
      {
        externalId: "audio-runtime-download",
        name: "Runtime Audio",
        state: "completed",
        progress: 1,
        sizeBytes: 123456,
        uploadedBytes: 0,
        ratio: 0,
        seedingTimeSeconds: 0,
        etaSeconds: 0,
        category: null,
        savePath: "/fixture-downloads",
        contentPath:
          scope === "single-file"
            ? "/fixture-downloads/payload/part-1.m4a"
            : "/fixture-downloads/payload",
        seeding: true,
        errorMessage: null,
      },
    ];
    await runtime.engine.enqueue("downloads.poll", {}, { idempotencyKey: "fixture-audio-poll" });
    if (scope === "archive-completion-refusal")
      await sql
        .raw(
          `create trigger refuse_audio_unpack_completion before update on unpack_operations
        when new.status = 'imported' begin select raise(abort, 'synthetic staging completion refusal'); end`
        )
        .execute(db);
    const crash =
      archive && scope !== "archive-completion-refusal"
        ? vi
            .spyOn(ImportExecutor.prototype, "execute")
            .mockRejectedValueOnce(new Error("Synthetic archive placement crash"))
        : null;
    const metadataCrash =
      scope === "desired-subroot-recovery"
        ? vi
            .spyOn(AudiobookRepository.prototype, "addPart")
            .mockRejectedValueOnce(new Error("Synthetic selected-root metadata crash"))
        : null;
    await runtime.engine.start();
    if (metadataCrash) {
      await vi.waitFor(
        async () => {
          const job = await db
            .selectFrom("jobs")
            .select(["status", "result"])
            .where("type", "=", "import.grab")
            .executeTakeFirstOrThrow();
          expect(job.status).toBe("succeeded");
          expect(JSON.parse(job.result!)).toMatchObject({ status: "needs_review" });
        },
        { timeout: 20000, interval: 50 }
      );
      metadataCrash.mockRestore();
      const pending = await db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(pending.status).toBe("pending");
      expect(await db.selectFrom("audiobook_representations").select("id").execute()).toHaveLength(
        0
      );
      const endpoint = `/api/v1/audiobooks/${targetEditionId()}/import-fulfillments`;
      const listed = await app.inject({ method: "GET", url: endpoint, headers: { cookie } });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().reviewOnlyRecords).toEqual([]);
      expect(listed.json().fulfillments).toHaveLength(1);
      expect(listed.json().fulfillments[0].planId).toBe(pending.plan_id);
      const recovered = await app.inject({
        method: "POST",
        url: `${endpoint}/${pending.plan_id}/recover`,
        headers: { cookie },
        payload: {},
      });
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(
        (
          await db
            .selectFrom("audiobook_import_fulfillments")
            .select("payload")
            .executeTakeFirstOrThrow()
        ).payload
      ).toBe(pending.payload);
      expect(probes).toBe(1);
      await runtime.engine.enqueue(
        "import.grab",
        { grabId: acquired.grabId },
        { idempotencyKey: "fixture-selected-root-metadata-settlement" }
      );
    }
    if (scope === "too-deep") {
      await vi.waitFor(
        async () => {
          const job = await db
            .selectFrom("jobs")
            .select(["status", "result"])
            .where("type", "=", "import.grab")
            .executeTakeFirstOrThrow();
          expect(job.status).toBe("succeeded");
          expect(JSON.parse(job.result!)).toMatchObject({
            status: "needs_review",
            reason: expect.stringMatching(/inventory/i),
          });
        },
        { timeout: 10000, interval: 50 }
      );
      expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(0);
      expect(
        (
          await db
            .selectFrom("grabs")
            .select("status")
            .where("id", "=", acquired.grabId!)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("completed");
      expect(await readFile(source, "utf8")).toBe("Synthetic acquired AAC fixture");
      return;
    }
    let retainedStage: string | null = null;
    if (archive) {
      await vi.waitFor(
        async () => {
          const job = await db
            .selectFrom("jobs")
            .select(["status", "result"])
            .where("type", "=", "import.grab")
            .executeTakeFirstOrThrow();
          expect(job.status).toBe("succeeded");
          expect(JSON.parse(job.result!)).toMatchObject({ status: "needs_review" });
        },
        { timeout: 10000, interval: 50 }
      );
      crash?.mockRestore();
      retainedStage = (
        await db.selectFrom("unpack_operations").select("staging_path").executeTakeFirstOrThrow()
      ).staging_path;
      expect(retainedStage).toBeTruthy();
      expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
      if (scope === "archive-completion-refusal") {
        expect(
          (
            await db
              .selectFrom("audiobook_acquisition_intents")
              .select("status")
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("journaled");
        expect(
          (
            await db
              .selectFrom("grabs")
              .select("status")
              .where("id", "=", acquired.grabId!)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("completed");
        await sql.raw("drop trigger refuse_audio_unpack_completion").execute(db);
        await db
          .updateTable("download_clients")
          .set({ settings: "{}" })
          .where("id", "=", clientId)
          .execute();
        await rename(retainedStage!, `${retainedStage!}-retained`);
      }
      if (scope === "archive-missing-stage") {
        expect(path.dirname(retainedStage!)).toBe(path.join(dir, "staging", "unpack"));
        await rename(retainedStage!, `${retainedStage!}-retained`);
      }
      if (scope === "archive-foreign-stage") {
        const foreign = path.join(dir, "foreign-stage");
        await mkdir(foreign);
        await db.updateTable("unpack_operations").set({ staging_path: foreign }).execute();
      }
      if (scope === "archive-corrupt-manifest")
        await db.updateTable("unpack_operations").set({ manifest: "{broken" }).execute();
      const archiveRetry = await runtime.engine.enqueue(
        "import.grab",
        { grabId: acquired.grabId },
        { idempotencyKey: "fixture-audio-archive-recovery" }
      );
      if (scope !== "archive-retry" && scope !== "archive-completion-refusal") {
        await vi.waitFor(
          async () => {
            const job = await db
              .selectFrom("jobs")
              .select(["status", "result"])
              .where("id", "=", archiveRetry)
              .executeTakeFirstOrThrow();
            expect(job.status).toBe("succeeded");
            expect(JSON.parse(job.result!)).toMatchObject({ status: "needs_review" });
          },
          { timeout: 10000, interval: 50 }
        );
        expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
        expect(
          await db.selectFrom("audiobook_representations").select("id").execute()
        ).toHaveLength(0);
        expect(probes).toBe(1);
        expect(await readFile(source)).toEqual(originalBytes);
        return;
      }
    }
    await vi.waitFor(
      async () => {
        const grab = await db
          .selectFrom("grabs")
          .select(["status", "failure_reason"])
          .where("id", "=", acquired.grabId!)
          .executeTakeFirstOrThrow();
        expect(grab.status, grab.failure_reason ?? "").toBe("imported");
      },
      { timeout: 20000, interval: 50 }
    );
    const child = await db
      .selectFrom("audiobook_acquisition_intents")
      .selectAll()
      .where("grab_id", "=", acquired.grabId!)
      .executeTakeFirstOrThrow();
    expect(child.status).toBe("completed");
    expect(child.representation_id).toBeTruthy();
    if (materialBinding !== null) {
      const original = JSON.parse(child.payload);
      expect(original).toMatchObject({
        version: 2,
        libraryRoot: selectedLibraryRoot,
        audioTarget: { version: 1, tier: "lossy", codec: "aac" },
        desiredAssignment: {
          sequence: 1,
          assignmentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          rootAuthoritySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
        materialBindingSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(original.materialBindingSha256).toBe(
        createHash("sha256").update(materialBinding).digest("hex")
      );
      const fulfillment = await db
        .selectFrom("audiobook_import_fulfillments")
        .select("payload")
        .executeTakeFirstOrThrow();
      const originalFulfillment = JSON.parse(fulfillment.payload);
      expect(originalFulfillment).toMatchObject({
        bindingVersion: 2,
        binding: materialBinding,
        libraryRoot: selectedLibraryRoot,
      });
      expect(
        path.relative(selectedLibraryRoot, originalFulfillment.parts[0].target).startsWith("..")
      ).toBe(false);
    }
    expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
    expect(await readFile(source)).toEqual(originalBytes);
    if (archive) {
      expect(probes).toBe(1);
      expect(
        await db
          .selectFrom("unpack_operations")
          .select(["status", "released_at"])
          .executeTakeFirstOrThrow()
      ).toMatchObject({ status: "imported", released_at: expect.any(String) });
      expect(
        (await db.selectFrom("unpack_operations").select("staging_path").executeTakeFirstOrThrow())
          .staging_path
      ).toBe(retainedStage);
    }
    const retry = await runtime.engine.enqueue(
      "import.grab",
      { grabId: acquired.grabId },
      { idempotencyKey: "fixture-audio-recovery" }
    );
    await vi.waitFor(
      async () => {
        expect(
          (
            await db
              .selectFrom("jobs")
              .select("status")
              .where("id", "=", retry)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("succeeded");
      },
      { timeout: 10000, interval: 50 }
    );
    expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
    expect(
      (
        await db
          .selectFrom("audiobook_acquisition_intents")
          .selectAll()
          .where("grab_id", "=", acquired.grabId!)
          .executeTakeFirstOrThrow()
      ).representation_id
    ).toBe(child.representation_id);
    expect(adds).toBe(1);
    if (scope.startsWith("desired-subroot")) {
      const beforeRecovery = await db
        .selectFrom("audiobook_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      const readonlyRuntime = createFixtureRuntime(db, true);
      try {
        const listedReadonly = await readonlyRuntime.audiobookImports.list(targetEditionId());
        expect(listedReadonly.reviewOnlyRecords).toEqual([]);
        expect(listedReadonly.fulfillments).toHaveLength(1);
        const readonlyRecovery = await readonlyRuntime.audiobookImports.recover(
          beforeRecovery.plan_id,
          targetEditionId()
        );
        expect(readonlyRecovery.representationId).toBe(child.representation_id);
      } finally {
        await readonlyRuntime.stop();
      }
      const desired = await readAudiobookDesiredAssignment(db, targetEditionId());
      await saveAudiobookDesiredAssignment(
        db,
        targetEditionId(),
        {
          expectedRevision: desired.revision,
          assignment: {
            qualityProfileId: null,
            rootFolderId: null,
            audioTarget: { version: 1, tier: "lossless", codec: "flac" },
          },
        },
        async () => {}
      );
      const endpoint = `/api/v1/audiobooks/${targetEditionId()}/import-fulfillments`;
      const listed = await app.inject({ method: "GET", url: endpoint, headers: { cookie } });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().fulfillments).toHaveLength(1);
      const recovered = await app.inject({
        method: "POST",
        url: `${endpoint}/${beforeRecovery.plan_id}/recover`,
        headers: { cookie },
        payload: {},
      });
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(recovered.json().representationId).toBe(child.representation_id);
      expect(
        await db.selectFrom("audiobook_import_fulfillments").selectAll().executeTakeFirstOrThrow()
      ).toEqual(beforeRecovery);
      expect(probes).toBe(1);
      await db.deleteFrom("root_folders").where("path", "=", selectedLibraryRoot).execute();
      const held = await app.inject({ method: "GET", url: endpoint, headers: { cookie } });
      expect(held.statusCode, held.body).toBe(200);
      expect(held.json().fulfillments).toEqual([]);
      expect(held.json().reviewOnlyRecords).toHaveLength(1);
      const denied = await app.inject({
        method: "POST",
        url: `${endpoint}/${beforeRecovery.plan_id}/recover`,
        headers: { cookie },
        payload: {},
      });
      expect(denied.statusCode, denied.body).toBe(409);
    }
  }
);

it.each(["outside", "symlink", "readonly"] as const)(
  "refuses V2 dispatch for a %s selected root before effects",
  async (kind) => {
    const root = path.join(dir, "media", "audiobooks");
    let selected = path.join(root, "Preferred");
    if (kind === "outside") {
      selected = path.join(dir, "media", "outside");
      await mkdir(selected, { recursive: true });
    } else if (kind === "symlink") {
      const outside = path.join(dir, "media", "outside");
      await mkdir(outside, { recursive: true });
      await mkdir(root, { recursive: true });
      selected = path.join(root, "Alias");
      await symlink(outside, selected, process.platform === "win32" ? "junction" : "dir");
    } else {
      await mkdir(selected, { recursive: true });
      await runtime.stop();
      runtime = createFixtureRuntime(ctx.handle.db, true);
    }
    const editionId = targetEditionId();
    const rootFolderId = randomUUID();
    await ctx.handle.db
      .insertInto("root_folders")
      .values({
        id: rootFolderId,
        domain: "audiobook",
        path: selected,
        label: "Runtime desired root",
        created_at: nowIso(),
      })
      .execute();
    const before = await readAudiobookDesiredAssignment(ctx.handle.db, editionId);
    await saveAudiobookDesiredAssignment(
      ctx.handle.db,
      editionId,
      {
        expectedRevision: before.revision,
        assignment: {
          qualityProfileId: null,
          rootFolderId,
          audioTarget: { version: 1, tier: "lossy", codec: "aac" },
        },
      },
      async () => {}
    );
    if (kind === "outside") {
      await expect(
        runtime.orchestrator.acquireAudiobook(ref, {
          manual: true,
          authorize: async () => {},
        })
      ).rejects.toThrow();
    } else {
      const result = await runtime.orchestrator.acquireAudiobook(ref, {
        manual: true,
        authorize: async () => {},
      });
      expect(result.grabbed).toBe(false);
    }
    expect(adds).toBe(0);
    expect(await ctx.handle.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  }
);

it("advances an empty bounded global Audio page across runtime restart, then scans legacy targets", async () => {
  const db = ctx.handle.db;
  const editionId = ref.slice("audiobook-edition:".length);
  const work = await db
    .selectFrom("audiobook_editions")
    .select("work_identity_id")
    .where("identity_id", "=", editionId)
    .executeTakeFirstOrThrow();
  const stamp = nowIso();
  const ids = Array.from(
    { length: 401 },
    (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
  );
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50);
    await db
      .insertInto("media_identities")
      .values(
        batch.map((id) => ({
          id,
          kind: "audiobook-edition" as const,
          created_at: stamp,
          updated_at: stamp,
        }))
      )
      .execute();
    await db
      .insertInto("audiobook_editions")
      .values(
        batch.map((identity_id) => ({
          identity_id,
          work_identity_id: work.work_identity_id,
          subtitle: null,
          language: null,
          abridged: null,
          publisher: null,
          publication_date: null,
          isbn: null,
          total_duration_seconds: null,
          expected_part_count: null,
          quality_profile_id: null,
          monitored: 1,
          manual_locks: "[]",
          created_at: stamp,
          updated_at: stamp,
        }))
      )
      .execute();
  }
  await db
    .insertInto("acquisition_exclusions")
    .values({
      id: randomUUID(),
      scope_type: "domain",
      domain: "audiobook",
      resource_ref: null,
      title: "Synthetic Audio-only exclusion",
      reason: "Bounded empty-page fixture",
      detail: null,
      created_at: stamp,
      created_by: null,
      cleared_at: null,
      cleared_by: null,
    })
    .execute();
  const movieId = await new MovieRepository(db).create({
    title: "Legacy Hunt target",
    year: 2026,
    status: "released",
  });
  const campaignId = await runtime.hunt.createCampaign({
    name: "All-domain bounded scan",
    type: "missing",
  });

  const first = await runtime.hunt.tick();
  const stored = await db
    .selectFrom("campaigns")
    .select("cursor")
    .where("id", "=", campaignId)
    .executeTakeFirstOrThrow();
  expect(first.searched).toEqual([]);
  expect(JSON.parse(stored.cursor!).after).toMatch(/^a:/);
  expect(adds).toBe(0);

  await runtime.stop();
  runtime = createFixtureRuntime(db);
  const resumed = await runtime.hunt.tick();
  expect(resumed.searched.map((target) => target.resourceRef)).toEqual([`movie:${movieId}`]);
  const afterTransition = await db
    .selectFrom("campaigns")
    .select("cursor")
    .where("id", "=", campaignId)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(afterTransition.cursor!).after).toMatch(/^m:/);
  expect(adds).toBe(0);
});
