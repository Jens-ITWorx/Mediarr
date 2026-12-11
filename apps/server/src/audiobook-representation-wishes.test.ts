import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookImport, AudiobookRepository } from "@mediarr/audiobooks";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { capabilityTable, type ClientJob } from "@mediarr/download-clients";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import type { RawRelease } from "@mediarr/indexers";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { listWanted } from "./services/wanted.js";
import { explainResource } from "./services/resourceExplanation.js";
import { listAudiobookHuntTargets } from "./services/audiobookHuntTargets.js";
import { listAudiobookCutoffHuntTargets } from "./services/audiobookRepresentationWishes.js";

/**
 * Ledger #286 — audiobook representation search (an alternative copy beside the current one) and
 * automatic upgrade detection, end to end on synthetic fixtures through the real runtime: cutoff →
 * Wanted / Hunt → admission → grab → journaled import beside the current copy → reviewed retirement
 * of the superseded copy. The current copy is never overwritten.
 */
let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
let runtime: ReturnType<typeof createRuntime>, app: Awaited<ReturnType<typeof buildApp>>;
let dir: string, cookie: string, editionId: string, ref: string;
let releases: RawRelease[], clientJobs: ClientJob[], adds: number;
let probeCodec: "mp3" | "flac";

const libraryRoot = () => path.join(dir, "media", "audiobooks");

function fixtureRuntime(db: Parameters<typeof createRuntime>[0]) {
  return createRuntime(db, {
    dataDir: dir,
    appConfig: { allowPrivateHosts: [], mediaRootsReadOnly: false },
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
      search: async () => releases,
    },
    testDownloadAdapter: {
      kind: "audio-wish-fixture",
      capabilities: capabilityTable("torrent", { reportsOutputPath: true }),
      testConnection: async () => ({ ok: true }),
      add: async () => {
        adds++;
        return { externalId: "audio-wish-download" };
      },
      getJobs: async () => clientJobs,
    },
    audiobookProbeRunner: async () => probeOutput(probeCodec),
  });
}

const probeOutput = (codec: "mp3" | "flac") =>
  JSON.stringify({
    format: { format_name: codec, duration: "60", tags: { track: "1" } },
    streams: [{ codec_type: "audio", codec_name: codec, channels: 2, duration: "60", tags: {} }],
    chapters: [],
  });

const api = (method: "GET" | "POST", url: string, payload?: unknown, headers = { cookie }) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

/** The current copy: an MP3 imported through the ordinary journaled pipeline. */
async function importCurrentCopy() {
  const source = path.join(dir, "seed", "book.mp3");
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "synthetic lossy current copy");
  const result = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: libraryRoot(),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
    probeRunner: async () => probeOutput("mp3"),
  }).importRepresentation(editionId, { sourceFiles: [{ path: source }] });
  expect(result.status, JSON.stringify(result)).toBe("imported");
  return { representationId: result.representationId!, file: result.files[0]! };
}

async function seedIndexerAndClient(downloadRoot: string) {
  const db = ctx.handle.db,
    stamp = nowIso();
  const indexerId = randomUUID();
  await db
    .insertInto("indexers")
    .values({
      id: indexerId,
      name: "Wish Audio indexer",
      protocol: "torznab",
      enabled: 1,
      priority: 0,
      url: "https://wish-fixture.invalid",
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
      id: randomUUID(),
      name: "Wish Audio client",
      kind: "audio-wish-fixture",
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
      indexerName: "Wish Audio indexer",
      title: "Wish Author Wish Audio FLAC",
      guid: randomUUID(),
      downloadUrl: null,
      magnetUrl: `magnet:?xt=urn:btih:${"b".repeat(40)}`,
      infohash: "b".repeat(40),
      sizeBytes: 223456,
      publishDate: stamp,
      seeders: 20,
      leechers: 0,
      protocol: "torrent",
      categories: [3030],
      flags: [],
    },
  ];
}

const walk = (folder: string): string[] =>
  existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(path.join(folder, entry.name)) : [path.join(folder, entry.name)]
      )
    : [];

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-audio-wish-"));
  const db = ctx.handle.db;
  releases = [];
  clientJobs = [];
  adds = 0;
  probeCodec = "flac";
  runtime = fixtureRuntime(db);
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
    payload: { username: "admin", password: "synthetic-audio-wish-only" },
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
  // the profile cutoff: lossless FLAC
  const profile = await db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
  await db
    .updateTable("quality_profiles")
    .set({
      audio_policy: JSON.stringify({
        version: 1,
        target: { version: 1, tier: "lossless", codec: "flac" },
      }),
    })
    .where("id", "=", profile.id)
    .execute();
  const repo = new AudiobookRepository(db);
  const author = await repo.findOrCreateAuthor({ name: "Wish Author" });
  const work = await repo.findOrCreateWork(author, { title: "Wish Audio" });
  editionId = await repo.createEdition({ workIdentityId: work });
  ref = `audiobook-edition:${editionId}`;
  await mkdir(libraryRoot(), { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.stop();
  await app?.close();
  await ctx?.cleanup();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("Audiobook upgrade detection", () => {
  it("evaluates the cutoff, feeds Wanted cutoff-unmet, the cutoff Hunt and the explanation", async () => {
    const current = await importCurrentCopy();
    const plan = await api("GET", `/audiobooks/${editionId}/representation-plan`);
    expect(plan.statusCode, plan.body).toBe(200);
    expect(plan.json().cutoff).toMatchObject({
      state: "unmet",
      currentRepresentationId: current.representationId,
      target: { tier: "lossless", codec: "flac" },
    });
    expect(plan.json().representations).toEqual([
      expect.objectContaining({ id: current.representationId, codec: "mp3", role: "current" }),
    ]);
    // Wanted cutoff-unmet before any wish exists (dynamic evaluation), never in Missing
    const cutoff = await listWanted(ctx.handle.db, { state: "cutoff", domain: "audiobook" });
    expect(cutoff.items).toEqual([
      expect.objectContaining({
        id: editionId,
        reasons: [expect.stringMatching(/^Upgrade wanted: Current copy is MP3 \(lossy\)/)],
      }),
    ]);
    const missing = await listWanted(ctx.handle.db, { state: "missing", domain: "audiobook" });
    expect(missing.items).toEqual([]);
    // the Missing Hunt still leaves the edition alone; the cutoff Hunt lists it
    expect((await listAudiobookHuntTargets(ctx.handle.db, null, 200)).targets).toEqual([]);
    expect((await listAudiobookCutoffHuntTargets(ctx.handle.db, null, 200)).targets).toEqual([
      { resourceRef: ref, cursorKey: `a:${editionId}` },
    ]);

    // automatic detection records exactly one upgrade wish (idempotent)
    const detected = await api("POST", "/audiobooks/upgrade-detection", {});
    expect(detected.statusCode, detected.body).toBe(200);
    expect(detected.json().created).toHaveLength(1);
    expect((await api("POST", "/audiobooks/upgrade-detection", {})).json().created).toEqual([]);
    const wished = (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json();
    expect(wished.wish).toMatchObject({
      purpose: "upgrade",
      label: "FLAC",
      status: "wanted",
      sourceRepresentationId: current.representationId,
      createdBy: "system:upgrade-detection",
      admission: { kind: "alternate" },
    });
    expect(
      (await listWanted(ctx.handle.db, { state: "cutoff", domain: "audiobook" })).items[0]!.reasons
    ).toEqual([expect.stringMatching(/^Upgrade wanted: FLAC/)]);
    const explanation = await explainResource(ctx.handle.db, runtime, ref);
    expect(explanation.search.blockers.map((b) => b.code)).not.toContain("has_files");
    expect(explanation.search.note).toMatch(/upgrade \(FLAC\) is wanted beside the current copy/);

    // admission: the witness carries the wish and searches the profile target
    const witness = await runtime.orchestrator.captureAudiobookIntent(ref, true, async () => {});
    expect(witness?.payload).toMatchObject({
      audioTarget: { version: 1, tier: "lossless", codec: "flac" },
      representationWish: {
        id: wished.wish.id,
        purpose: "upgrade",
        label: "FLAC",
        sourceRepresentationId: current.representationId,
      },
    });
  });

  it("does not detect an upgrade for unknown evidence, a met cutoff or disabled upgrades", async () => {
    const current = await importCurrentCopy();
    await ctx.handle.db
      .updateTable("audiobook_representations")
      .set({ container: "unknown" })
      .where("id", "=", current.representationId)
      .execute();
    expect(
      (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json().cutoff.state
    ).toBe("unknown");
    expect((await api("POST", "/audiobooks/upgrade-detection", {})).json().created).toEqual([]);
    await ctx.handle.db
      .updateTable("audiobook_representations")
      .set({ container: "flac" })
      .where("id", "=", current.representationId)
      .execute();
    expect(
      (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json().cutoff.state
    ).toBe("met");
    expect((await api("POST", "/audiobooks/upgrade-detection", {})).json().created).toEqual([]);
    expect(
      (await api("POST", `/audiobooks/${editionId}/representation-wishes`, { purpose: "upgrade" }))
        .statusCode
    ).toBe(409);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representation_wishes").select("id").execute()
    ).toEqual([]);
  });

  it("acquires the upgrade beside the current copy end to end and retires the old copy only after review", async () => {
    const db = ctx.handle.db;
    const current = await importCurrentCopy();
    const currentBefore = await stat(current.file, { bigint: true });
    const downloadRoot = path.join(dir, "downloads");
    await mkdir(path.join(downloadRoot, "payload"), { recursive: true });
    const download = path.join(downloadRoot, "payload", "part-1.flac");
    await writeFile(download, "synthetic lossless upgrade bytes");
    await seedIndexerAndClient(downloadRoot);

    // an Audio cutoff Hunt records the upgrade wish and grabs it
    const created = await api("POST", "/hunt/campaigns", {
      name: "Audio cutoff",
      type: "cutoff",
      domain: "audiobook",
    });
    expect(created.statusCode, created.body).toBe(201);
    const preview = await runtime.hunt.preview(created.json().id);
    expect(preview?.selected.map((target) => target.resourceRef)).toEqual([ref]);
    const tick = await runtime.hunt.tick();
    expect(tick.searched).toHaveLength(1);
    expect(adds).toBe(1);
    const wish = await db
      .selectFrom("audiobook_representation_wishes")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(wish).toMatchObject({ purpose: "upgrade", status: "wanted" });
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
    expect(JSON.parse(intent.payload).representationWish).toMatchObject({ id: wish.id });
    // a wish being acquired cannot be cancelled
    expect(
      (await api("POST", `/audiobooks/${editionId}/representation-wishes/${wish.id}/cancel`))
        .statusCode
    ).toBe(409);

    clientJobs = [
      {
        externalId: "audio-wish-download",
        name: "Wish Audio",
        state: "completed",
        progress: 1,
        sizeBytes: 223456,
        uploadedBytes: 0,
        ratio: 0,
        seedingTimeSeconds: 0,
        etaSeconds: 0,
        category: null,
        savePath: "/fixture-downloads",
        contentPath: "/fixture-downloads/payload",
        seeding: true,
        errorMessage: null,
      },
    ];
    await runtime.engine.enqueue("downloads.poll", {}, { idempotencyKey: "fixture-wish-poll" });
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        const row = await db
          .selectFrom("grabs")
          .select(["status", "failure_reason"])
          .where("id", "=", grab.id)
          .executeTakeFirstOrThrow();
        expect(row.status, row.failure_reason ?? "").toBe("imported");
      },
      { timeout: 20000, interval: 50 }
    );
    await runtime.stop();

    // the upgrade is a NEW, non-default representation in its own sibling folder
    const reps = await db
      .selectFrom("audiobook_representations")
      .select(["id", "status", "is_default", "container"])
      .where("edition_identity_id", "=", editionId)
      .orderBy("created_at")
      .execute();
    expect(reps).toHaveLength(2);
    const upgrade = reps.find((rep) => rep.id !== current.representationId)!;
    expect(upgrade).toMatchObject({ status: "filled", is_default: 0, container: "flac" });
    const upgradeFile = await db
      .selectFrom("audiobook_parts as p")
      .innerJoin("file_assets as f", "f.id", "p.file_asset_id")
      .select("f.path")
      .where("p.representation_id", "=", upgrade.id)
      .executeTakeFirstOrThrow();
    expect(path.basename(path.dirname(upgradeFile.path))).toBe(
      `${path.basename(path.dirname(current.file))} [FLAC]`
    );
    expect(await readFile(upgradeFile.path, "utf8")).toBe("synthetic lossless upgrade bytes");
    // the current copy was not touched
    const currentAfter = await stat(current.file, { bigint: true });
    expect(await readFile(current.file, "utf8")).toBe("synthetic lossy current copy");
    expect([currentAfter.ino, currentAfter.mtimeNs]).toEqual([
      currentBefore.ino,
      currentBefore.mtimeNs,
    ]);
    expect(reps.find((rep) => rep.id === current.representationId)).toMatchObject({
      status: "filled",
      is_default: 1,
    });
    // the wish closed as filled in the completion transaction; the cutoff is met
    expect(
      await db
        .selectFrom("audiobook_representation_wishes")
        .select(["status", "representation_id"])
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "filled", representation_id: upgrade.id });
    const plan = (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json();
    expect(plan.cutoff.state).toBe("met");
    expect(plan.wish).toBeNull();
    expect(
      plan.representations.find((rep: { id: string }) => rep.id === current.representationId).role
    ).toBe("superseded");
    expect((await listWanted(db, { state: "cutoff", domain: "audiobook" })).items).toEqual([]);

    // the old copy is offered for reviewed retirement, bound to its exact files
    const review = await api(
      "GET",
      `/audiobooks/${editionId}/representations/${current.representationId}/retirement-review`
    );
    expect(review.statusCode, review.body).toBe(200);
    expect(review.json()).toMatchObject({
      offered: true,
      superseded: true,
      replacementRepresentationId: upgrade.id,
      fileCount: 2, // the audio part and its journaled metadata.opf sidecar
    });
    // a stale revision changes nothing
    const stale = await api(
      "POST",
      `/audiobooks/${editionId}/representations/${current.representationId}/retirement`,
      { expectedRevision: "0".repeat(64) }
    );
    expect(stale.json()).toMatchObject({ status: "reconciliation_required", filesRecycled: 0 });
    expect(existsSync(current.file)).toBe(true);
    const retired = await api(
      "POST",
      `/audiobooks/${editionId}/representations/${current.representationId}/retirement`,
      { expectedRevision: review.json().revision }
    );
    expect(retired.statusCode, retired.body).toBe(200);
    expect(retired.json()).toMatchObject({ status: "removed", filesRecycled: 2 });
    expect(existsSync(current.file)).toBe(false);
    expect(existsSync(upgradeFile.path)).toBe(true);
    // S2: recycled bytes live in the library root's .mediarr-recycle (legacy: <data>/recycle)
    expect(
      walk(dir).filter((file) => /[\\/](\.mediarr-)?recycle[\\/]/.test(file)).length
    ).toBeGreaterThanOrEqual(1);
    const after = await db
      .selectFrom("audiobook_representations")
      .select(["id", "status", "is_default"])
      .where("edition_identity_id", "=", editionId)
      .orderBy("created_at")
      .execute();
    expect(after).toEqual([
      { id: current.representationId, status: "retired", is_default: 0 },
      { id: upgrade.id, status: "filled", is_default: 1 },
    ]);
    // nothing became unwanted: still monitored, no tombstone, Missing stays empty
    expect(
      (
        await db
          .selectFrom("audiobook_editions")
          .select("monitored")
          .where("identity_id", "=", editionId)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(1);
    expect(await db.selectFrom("deletion_tombstones").select("id").execute()).toEqual([]);
    expect((await listWanted(db, { state: "missing", domain: "audiobook" })).items).toEqual([]);
    // the only remaining copy is never offered for retirement
    const only = await api(
      "GET",
      `/audiobooks/${editionId}/representations/${upgrade.id}/retirement-review`
    );
    expect(only.json()).toMatchObject({ offered: false });
  });
});

describe("Audiobook alternative representation", () => {
  it("records, admits and cancels an alternative copy beside the current one", async () => {
    const current = await importCurrentCopy();
    const invalid = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
    });
    expect(invalid.statusCode).toBe(400);
    const same = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
      audioTarget: { version: 1, tier: "lossy", codec: "mp3" },
    });
    expect(same.statusCode, same.body).toBe(409);
    const created = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
      audioTarget: { version: 1, tier: "lossy", codec: "opus" },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ purpose: "alternative", label: "OPUS" });
    const duplicate = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
      audioTarget: { version: 1, tier: "lossless" },
    });
    expect(duplicate.statusCode).toBe(409);
    // the Wanted cutoff and the witness follow the alternative's own exact rendition goal
    expect(
      (await listWanted(ctx.handle.db, { state: "cutoff", domain: "audiobook" })).items[0]!.reasons
    ).toEqual(["Alternative representation wanted: OPUS"]);
    const witness = await runtime.orchestrator.captureAudiobookIntent(ref, true, async () => {});
    expect(witness?.payload).toMatchObject({
      audioTarget: { version: 1, tier: "lossy", codec: "opus" },
      representationWish: { id: created.json().id, purpose: "alternative", label: "OPUS" },
    });
    expect(witness?.policy.audioPolicy?.target).toEqual({
      version: 1,
      tier: "lossy",
      codec: "opus",
    });

    const cancelled = await api(
      "POST",
      `/audiobooks/${editionId}/representation-wishes/${created.json().id}/cancel`
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(
      (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json().wish
    ).toBeNull();
    // with no wish, a present audiobook is blocked for acquisition again (legacy admission)
    expect(await runtime.orchestrator.captureAudiobookIntent(ref, true, async () => {})).toBeNull();
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_representations")
        .select(["status", "is_default"])
        .where("id", "=", current.representationId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "filled", is_default: 1 });
  });

  it("refuses a wish without a complete current copy", async () => {
    const response = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
      audioTarget: { version: 1, tier: "lossless", codec: "flac" },
    });
    expect(response.statusCode).toBe(409);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representation_wishes").select("id").execute()
    ).toEqual([]);
  });

  it("denies non-admin, deny-all and Observe mutations without writing anything", async () => {
    const current = await importCurrentCopy();
    const wishCount = async () =>
      (await ctx.handle.db.selectFrom("audiobook_representation_wishes").select("id").execute())
        .length;
    const mutations = () => [
      api("POST", `/audiobooks/${editionId}/representation-wishes`, {
        purpose: "alternative",
        audioTarget: { version: 1, tier: "lossless", codec: "flac" },
      }),
      api("POST", "/audiobooks/upgrade-detection", {}),
      api(
        "POST",
        `/audiobooks/${editionId}/representations/${current.representationId}/retirement`,
        {
          expectedRevision: "a".repeat(64),
        }
      ),
    ];
    // unauthenticated
    expect(
      (
        await api(
          "POST",
          `/audiobooks/${editionId}/representation-wishes`,
          { purpose: "upgrade" },
          { cookie: "" }
        )
      ).statusCode
    ).toBe(401);
    // Observe
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: true },
        })
      ).statusCode
    ).toBe(200);
    // Observe is refused at the deny-all boundary before any handler runs
    for (const response of await Promise.all(mutations()))
      expect(response.statusCode, response.body).toBe(503);
    expect(await wishCount()).toBe(0);
    // reading the plan stays available
    expect((await api("GET", `/audiobooks/${editionId}/representation-plan`)).statusCode).toBe(200);
    await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: false },
    });
    // deny-all side effects
    await ctx.handle.db
      .updateTable("app_settings")
      .set({ value: "1" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    for (const response of await Promise.all(mutations()))
      expect([403, 503], response.body).toContain(response.statusCode);
    expect(await wishCount()).toBe(0);
    await ctx.handle.db
      .updateTable("app_settings")
      .set({ value: "0" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    // a non-admin user
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    for (const response of await Promise.all(mutations()))
      expect(response.statusCode, response.body).toBe(403);
    expect(
      (
        await api(
          "GET",
          `/audiobooks/${editionId}/representations/${current.representationId}/retirement-review`
        )
      ).statusCode
    ).toBe(403);
    expect(await wishCount()).toBe(0);
    expect(existsSync(current.file)).toBe(true);
  });
});

/** A second complete copy imported beside the current one (as the wish import does). */
async function importAlternateCopy() {
  const source = path.join(dir, "seed-alt", "book.flac");
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "synthetic lossless alternate copy");
  const result = await new AudiobookImport(ctx.handle.db, {
    libraryRoot: libraryRoot(),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
    probeRunner: async () => probeOutput("flac"),
  }).importRepresentation(editionId, {
    sourceFiles: [{ path: source }],
    alternate: { label: "FLAC" },
  });
  expect(result.status, JSON.stringify(result)).toBe("imported");
  return { representationId: result.representationId!, file: result.files[0]! };
}

async function insertGrab(status: "failed" | "abandoned" | "downloading" | "imported") {
  const id = randomUUID();
  await ctx.handle.db
    .insertInto("grabs")
    .values({
      id,
      resource_ref: ref,
      release_title: "Synthetic wish release",
      status,
      grabbed_at: nowIso(),
      correlation_id: randomUUID(),
      completed_at: null,
      import_plan_id: null,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: status === "failed" ? "synthetic client rejection" : null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: null,
    })
    .execute();
  return id;
}

describe("Audiobook representation review findings", () => {
  it("does not treat a pending intent whose grab failed as acquiring (P2-1)", async () => {
    await importCurrentCopy();
    const created = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
      audioTarget: { version: 1, tier: "lossless", codec: "flac" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const wishId = created.json().id as string;
    const pendingIntent = async (grabId: string) =>
      ctx.handle.db
        .insertInto("audiobook_acquisition_intents")
        .values({
          grab_id: grabId,
          edition_identity_id: editionId,
          payload: JSON.stringify({ representationWish: { id: wishId } }),
          status: "pending",
          plan_id: null,
          representation_id: null,
          created_at: nowIso(),
          updated_at: nowIso(),
          completed_at: null,
        })
        .execute();
    // an active grab keeps the wish in flight
    const active = await insertGrab("downloading");
    await pendingIntent(active);
    const inFlight = (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json();
    expect(inFlight.wish.acquiring).toBe(true);
    // once that grab failed, the stranded pending intent no longer pins the wish
    await ctx.handle.db
      .updateTable("grabs")
      .set({ status: "failed" })
      .where("id", "=", active)
      .execute();
    await pendingIntent(await insertGrab("abandoned"));
    const plan = (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json();
    expect(plan.wish.acquiring).toBe(false);
    const cancelled = await api(
      "POST",
      `/audiobooks/${editionId}/representation-wishes/${wishId}/cancel`
    );
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    // and a new wish can be recorded again
    const again = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
      audioTarget: { version: 1, tier: "lossy", codec: "opus" },
    });
    expect(again.statusCode, again.body).toBe(201);
  });

  it("surfaces an unreadable policy as an explicit unavailable cutoff and decides nothing (P2-2)", async () => {
    await importCurrentCopy();
    expect((await api("POST", "/audiobooks/upgrade-detection", {})).json().created).toHaveLength(1);
    await ctx.handle.db.updateTable("quality_profiles").set({ audio_policy: "{corrupt" }).execute();
    const plan = (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json();
    expect(plan.cutoff).toMatchObject({
      state: "unavailable",
      reason: expect.stringMatching(/Audio policy could not be read/),
    });
    // neither detection nor settlement closes the recorded upgrade on an unavailable evaluation
    expect((await api("POST", "/audiobooks/upgrade-detection", {})).json().created).toEqual([]);
    expect(
      (
        await ctx.handle.db
          .selectFrom("audiobook_representation_wishes")
          .select("status")
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("wanted");
    const wanted = await listWanted(ctx.handle.db, { state: "cutoff", domain: "audiobook" });
    expect(wanted.items[0]?.reasons[0]).toMatch(/^Upgrade wanted: FLAC/);
  });

  it("cancels a recorded upgrade whose profile target drifted and records a fresh one", async () => {
    await importCurrentCopy();
    await api("POST", "/audiobooks/upgrade-detection", {});
    await ctx.handle.db
      .updateTable("quality_profiles")
      .set({
        audio_policy: JSON.stringify({
          version: 1,
          target: { version: 1, tier: "lossy", codec: "opus" },
        }),
      })
      .execute();
    // a drifted upgrade is never dispatched under the old label
    await expect(
      runtime.orchestrator.captureAudiobookIntent(ref, true, async () => {})
    ).rejects.toThrow(/unavailable/);
    expect((await api("POST", "/audiobooks/upgrade-detection", {})).json().created).toHaveLength(1);
    const wishes = await ctx.handle.db
      .selectFrom("audiobook_representation_wishes")
      .select(["status", "label"])
      .orderBy("created_at")
      .execute();
    expect(wishes).toEqual([
      { status: "cancelled", label: "FLAC" },
      { status: "wanted", label: "OPUS" },
    ]);
  });

  it("never records audiobook wishes or second copies from a global cutoff campaign (P2-3)", async () => {
    await importCurrentCopy();
    const downloadRoot = path.join(dir, "downloads");
    await mkdir(downloadRoot, { recursive: true });
    await seedIndexerAndClient(downloadRoot);
    for (const type of ["cutoff", "upgrade"] as const) {
      const created = await api("POST", "/hunt/campaigns", {
        name: `Global ${type}`,
        type,
        domain: null,
      });
      expect(created.statusCode, created.body).toBe(201);
      const preview = await runtime.hunt.preview(created.json().id);
      expect(preview?.selected.map((target) => target.resourceRef) ?? []).not.toContain(ref);
    }
    await runtime.hunt.tick();
    expect(adds).toBe(0);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representation_wishes").select("id").execute()
    ).toEqual([]);
    expect(await ctx.handle.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });

  it("retires at most one of two copies when retirements race each other (P2-4)", async () => {
    const a = await importCurrentCopy();
    const b = await importAlternateCopy();
    const reviewOf = async (id: string) =>
      (await api("GET", `/audiobooks/${editionId}/representations/${id}/retirement-review`)).json();
    const ra = await reviewOf(a.representationId),
      rb = await reviewOf(b.representationId);
    expect(ra).toMatchObject({ offered: true, replacementRepresentationId: b.representationId });
    expect(rb).toMatchObject({ offered: true, replacementRepresentationId: a.representationId });
    const results = await Promise.all([
      api("POST", `/audiobooks/${editionId}/representations/${a.representationId}/retirement`, {
        expectedRevision: ra.revision,
      }),
      api("POST", `/audiobooks/${editionId}/representations/${b.representationId}/retirement`, {
        expectedRevision: rb.revision,
      }),
    ]);
    const statuses = results.map((response) => response.json().status).sort();
    expect(statuses).toEqual(["reconciliation_required", "removed"]);
    const reps = await ctx.handle.db
      .selectFrom("audiobook_representations")
      .select(["id", "status", "is_default"])
      .where("edition_identity_id", "=", editionId)
      .execute();
    const survivor = reps.filter((rep) => rep.status === "filled");
    expect(survivor).toHaveLength(1);
    expect(survivor[0]!.is_default).toBe(1);
    expect(existsSync(survivor[0]!.id === a.representationId ? a.file : b.file)).toBe(true);
    // the retired copy's marker is settled; the survivor is now the only copy and not offered
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_representation_retirements")
        .select("state")
        .execute()
    ).toEqual([{ state: "retired" }]);
    expect((await reviewOf(survivor[0]!.id)).offered).toBe(false);
  });

  it("blocks retirement while another retirement of the edition needs review", async () => {
    const a = await importCurrentCopy();
    const b = await importAlternateCopy();
    await ctx.handle.db
      .insertInto("audiobook_representation_retirements")
      .values({
        representation_id: b.representationId,
        edition_identity_id: editionId,
        replacement_representation_id: a.representationId,
        state: "review",
        plan_id: null,
        reason: "synthetic interrupted retirement",
        created_by: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const review = (
      await api(
        "GET",
        `/audiobooks/${editionId}/representations/${a.representationId}/retirement-review`
      )
    ).json();
    expect(review).toMatchObject({
      offered: false,
      reason: expect.stringMatching(/being retired/),
    });
    const refused = await api(
      "POST",
      `/audiobooks/${editionId}/representations/${a.representationId}/retirement`,
      { expectedRevision: review.revision }
    );
    expect(refused.json()).toMatchObject({ status: "reconciliation_required", filesRecycled: 0 });
    expect(existsSync(a.file) && existsSync(b.file)).toBe(true);
  });

  it("explains a filled wish without a doubled code and flags a stale chapter timeline", async () => {
    const current = await importCurrentCopy();
    const created = await api("POST", `/audiobooks/${editionId}/representation-wishes`, {
      purpose: "alternative",
      audioTarget: { version: 1, tier: "lossless", codec: "flac" },
    });
    const grabId = await insertGrab("imported");
    const fulfillment = await ctx.handle.db
      .selectFrom("audiobook_import_fulfillments")
      .select("plan_id")
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .insertInto("audiobook_acquisition_intents")
      .values({
        grab_id: grabId,
        edition_identity_id: editionId,
        payload: JSON.stringify({ representationWish: { id: created.json().id } }),
        status: "completed",
        plan_id: fulfillment.plan_id,
        representation_id: current.representationId,
        created_at: nowIso(),
        updated_at: nowIso(),
        completed_at: nowIso(),
      })
      .execute();
    const explanation = await explainResource(ctx.handle.db, runtime, ref);
    const codes = explanation.search.blockers.map((blocker) => blocker.code);
    expect(codes).toContain("wish_filled");
    expect(codes).not.toContain("wish_wish_filled");
    await new AudiobookRepository(ctx.handle.db).setChapters(editionId, [
      {
        idx: 0,
        title: "One",
        startSeconds: 0,
        endSeconds: 600,
        source: "manual",
        locked: false,
        provenance: null,
      },
    ]);
    const plan = (await api("GET", `/audiobooks/${editionId}/representation-plan`)).json();
    expect(plan.chapters).toMatchObject({ state: "needs_refresh" });
  });
});
