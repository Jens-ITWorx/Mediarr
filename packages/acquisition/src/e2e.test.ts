import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql, type IndexersTable } from "@mediarr/database";
import { FileAssetRepository,
  MovieRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
  IdentityRepository,
  bindTmdbEpisodeOrderIdentity,
  AcquisitionExclusionRepository,
} from "@mediarr/domain";
import {
  capabilityTable,
  AdapterRegistry,
  ClientRouter,
  DownloadDispatchRejected,
  DownloadPoller,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import {
  cleanupPreparedImport,
  prepareImportOutput,
  RecycleBin,
  scanPayload,
  statIdentity,
  OwnershipGraph,
} from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { DecisionEngine, type DecisionPolicy } from "@mediarr/release-engine";
import { AcquisitionOrchestrator } from "./orchestrator.js";
import { blockedReleaseTitles } from "./blocklist.js";
import * as videoHistoryAdmission from "./video-upgrade-admission.js";
import { mintTestCapability } from "@mediarr/effects/testing";
import { buildTestTorrent } from "../../download-clients/src/test-fixtures.js";

let dbCtx: TestDbContext;
let tmp: string;
let releases: RawRelease[] = [];
let fake: FakeClientAdapter;
let orchestrator: AcquisitionOrchestrator;
let orchestratorDependencies: ConstructorParameters<typeof AcquisitionOrchestrator>[0];
let events: EventLog;
let poller: DownloadPoller;
let indexerId: string;
let allowOutputMapping = true;

/** Download client fake: add() records the job; tests "complete" it by materializing files. */
class FakeClientAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", {
    supportsPause: true,
    supportsRemove: true,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
  });
  jobs = new Map<string, ClientJob>();
  added: { externalId: string; title: string; fileName?: string }[] = [];
  /**
   * C2/B4 dispatch-outcome simulation:
   *  - "none": normal accept
   *  - "reject": PROVEN client rejection (throws DownloadDispatchRejected) — no side effect
   *  - "unknown": transport error (throws generic) — no side effect, outcome unknown
   *  - "sideEffectThenThrow": the client ACCEPTS (job recorded) then the response is lost (throws)
   */
  failMode: "none" | "reject" | "unknown" | "sideEffectThenThrow" = "none";
  /** legacy hook kept for older tests — maps to "unknown" */
  get failAdd(): boolean {
    return this.failMode !== "none";
  }
  set failAdd(v: boolean) {
    this.failMode = v ? "unknown" : "none";
  }

  /** FE082: what the client's own connection test answers */
  connectionOk = true;
  async testConnection() {
    return { ok: this.connectionOk };
  }
  async add(
    _cap: unknown,
    _config: unknown,
    input: { releaseTitle?: string; correlationId?: string; fileName?: string; fileContent?: Uint8Array }
  ) {
    if (this.failMode === "reject")
      throw new DownloadDispatchRejected("client rejected the torrent");
    if (this.failMode === "unknown") throw new Error("connection reset before response");
    const externalId = randomUUID();
    this.added.push({ externalId, title: input.releaseTitle ?? "?", ...(input.fileName ? { fileName: input.fileName } : {}) });
    this.jobs.set(externalId, {
      externalId,
      name: input.releaseTitle ?? "?",
      state: "downloading",
      progress: 0.1,
      sizeBytes: 1000,
      uploadedBytes: 0,
      ratio: 0,
      seedingTimeSeconds: 0,
      etaSeconds: null,
      category: null,
      // V3-H9: a real client carries the Mediarr correlation id as a tag → adoptable by correlation
      tags: input.correlationId ? [input.correlationId] : [],
      savePath: null,
      contentPath: null,
      seeding: false,
      errorMessage: null,
    });
    // the client accepted (job recorded) but the response is lost on the way back
    if (this.failMode === "sideEffectThenThrow") throw new Error("timeout after client accepted");
    return { externalId };
  }
  async getJobs(): Promise<ClientJob[]> {
    return [...this.jobs.values()];
  }
  complete(externalId: string, contentPath: string): void {
    const job = this.jobs.get(externalId)!;
    this.jobs.set(externalId, {
      ...job,
      state: "completed",
      progress: 1,
      contentPath,
      seeding: true,
    });
  }
}

function release(title: string, overrides: Partial<RawRelease> = {}): RawRelease {
  return {
    indexerId,
    indexerName: "FakeIdx",
    title,
    guid: randomUUID(),
    downloadUrl: `https://idx.example/dl/${encodeURIComponent(title)}.torrent`,
    magnetUrl: null,
    infohash: randomUUID().replace(/-/g, "").slice(0, 40),
    sizeBytes: 4 * 1024 ** 3,
    publishDate: new Date(Date.now() - 86_400_000).toISOString(),
    seeders: 100,
    leechers: 3,
    categories: [2000],
    flags: [],
    protocol: "torrent",
    ...overrides,
  };
}

const POLICY: DecisionPolicy = {
  profileId: "p1",
  allowedQualities: [
    "HDTV-720p",
    "WEBDL-720p",
    "HDTV-1080p",
    "WEBDL-1080p",
    "Bluray-1080p",
    "Remux-1080p",
    "WEBDL-2160p",
  ],
  cutoff: "WEBDL-1080p",
  upgradesAllowed: true,
  minFormatScore: 0,
  cutoffFormatScore: null,
  formatScores: {},
  sizeLimits: {},
  minimumSeeders: 1,
  delay: {
    preferredProtocol: "either",
    torrentDelayMinutes: 0,
    usenetDelayMinutes: 0,
    bypassAboveFormatScore: null,
  },
  formats: [],
};

beforeEach(async () => {
  allowOutputMapping = true;
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-e2e-"));
  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  for (const [id, resolution] of [["qp-hd", "1080p"], ["qp-uhd", "2160p"]] as const) {
    await db.insertInto("quality_profiles").values({
      id, name: id, items: JSON.stringify([`WEBDL-${resolution}`, `Bluray-${resolution}`, `Remux-${resolution}`]),
      cutoff: `Bluray-${resolution}`, upgrades_allowed: 1, min_format_score: 0,
      cutoff_format_score: null, format_scores: "{}", size_limits: "{}",
      created_at: nowIso(), updated_at: nowIso(),
    }).execute();
  }
  events = new EventLog(db);

  indexerId = randomUUID();
  const indexerRow: IndexersTable = {
    id: indexerId,
    name: "FakeIdx",
    protocol: "torznab",
    enabled: 1,
    priority: 0,
    url: "http://fake.invalid/api",
    api_key: null,
    categories: "[]",
    definition_id: null,
    settings: "{}",
    request_delay_ms: null,
    rate_limit_per_hour: null,
    query_limit_per_day: null,
    grab_limit_per_day: null,
    minimum_seeders: null,
    seed_ratio: 1.5,
    seed_time_minutes: 60,
    pack_seed_time_minutes: null,
    proxy: null,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  await db.insertInto("indexers").values(indexerRow).execute();

  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        tvSearch: { available: true, params: ["q", "season", "ep"] },
        movieSearch: { available: true, params: ["q"] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] },
        categories: [2000, 5000],
      };
    },
    async search() {
      return releases;
    },
  };
  const planner = new SearchPlanner(db, () => scripted);

  fake = new FakeClientAdapter();
  const registry = new AdapterRegistry();
  registry.register(fake);
  const router = new ClientRouter(db, registry);
  await db
    .insertInto("download_clients")
    .values({
      id: "client1",
      name: "fake-client",
      kind: "fake",
      enabled: 1,
      priority: 0,
      host: "localhost",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: "{}",
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  poller = new DownloadPoller(db, router);

  orchestratorDependencies = {
    db,
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "test.dispatch", "normal"),
    filesystemWriteCapability: async () =>
      mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"),
    planner,
    clientRouter: router,
    resolveDownloadOutputPath: async (_clientId, reportedPath) =>
      allowOutputMapping ? { path: reportedPath, root: path.join(tmp, "downloads") } : null,
    events,
    libraryRoots: {
      movie: path.join(tmp, "library", "movies"),
      series: path.join(tmp, "library", "tv"),
    },
    importPolicy: { preferHardlink: true, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
    prepareImportOutput: async ({ sourcePath, signal, onProgress }) => {
      const authorizeWrite = async () =>
        mintTestCapability("FILESYSTEM_WRITE", "test.unpack", "normal");
      const prepared = await prepareImportOutput(sourcePath, {
        stagingRoot: path.join(tmp, "staging", "unpack"),
        authorizeWrite,
        minFreeBytes: 0,
        ...(signal ? { signal } : {}),
        ...(onProgress
          ? {
              onProgress: (progress) =>
                onProgress(
                  progress.completedBytes,
                  progress.totalBytes || null,
                  `unpack:${progress.phase.toLowerCase()}`
                ),
            }
          : {}),
      });
      return {
        outputPath: prepared.outputPath,
        staged: prepared.staged,
        archives: prepared.archives.length,
        totalUncompressedBytes: prepared.totalUncompressedBytes,
        cleanup: () => cleanupPreparedImport(prepared, authorizeWrite),
      };
    },
    // §30 — the REAL payload gate, wired exactly as the server runtime wires it, so the E2E proves
    // the pipeline actually fails closed rather than proving a mock does.
    screenPayload: async ({ files }) => {
      const result = await scanPayload(files);
      if (!result.failClosed) return { failClosed: false, reason: null };
      const [first] = result.denied;
      return { failClosed: true, reason: `${path.basename(first!.path)} — ${first!.reason}` };
    },
    userSeedPolicy: { minRatio: 2.0 },
    // per-slot policies for the representation test (M18)
    loadPolicyForProfile: async (profileId) => {
      if (profileId === "qp-uhd")
        return {
          ...POLICY,
          allowedQualities: ["WEBDL-2160p", "Bluray-2160p", "Remux-2160p"],
          cutoff: "Bluray-2160p",
        };
      if (profileId === "qp-hd")
        return {
          ...POLICY,
          allowedQualities: ["WEBDL-1080p", "Bluray-1080p"],
          cutoff: "Bluray-1080p",
        };
      return POLICY;
    },
  };
  orchestrator = new AcquisitionOrchestrator(orchestratorDependencies);
  await fsp.mkdir(path.join(tmp, "downloads"), { recursive: true });
});

afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** materialize a completed download on disk and run the poller so the grab transitions */
async function completeDownload(grabId: string, files: Record<string, string>): Promise<string> {
  const grab = await dbCtx.handle.db
    .selectFrom("grabs")
    .selectAll()
    .where("id", "=", grabId)
    .executeTakeFirstOrThrow();
  const outDir = path.join(
    tmp,
    "downloads",
    grab.release_title.slice(0, 60).replace(/[^A-Za-z0-9. -]/g, "_")
  );
  await fsp.mkdir(outDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await fsp.writeFile(path.join(outDir, name), content.repeat(500));
  }
  const single =
    Object.keys(files).length === 1 ? path.join(outDir, Object.keys(files)[0]!) : outDir;
  fake.complete(grab.external_client_job_id!, single);
  const outcomes = await poller.pollOnce();
  expect(outcomes.find((o) => o.grabId === grabId)!.transition).toBe("completed");
  return single;
}

async function fixtureProtect(kind: "movie" | "series", id: string) {
  await sql`insert into video_upgrade_protection(kind,parent_id,protected,revision,updated_at,actor_id) values(${kind},${id},1,${"a".repeat(64)},${nowIso()},'fixture-admin') on conflict(kind,parent_id) do update set protected=1`.execute(dbCtx.handle.db);
}
describe("movie vertical slice (G02)", () => {
  it("a torrent grab without a recorded seed contract still keeps its source at import", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({ title: "Arrival", year: 2016, status: "released" });
    releases = [release("Arrival.2016.1080p.BluRay.x264-GRP")];
    const result = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(result.grabbed).toBe(true);
    // an adopted intent or an interrupted dispatch: no contract was ever recorded
    await dbCtx.handle.db.deleteFrom("seed_contracts").where("grab_id", "=", result.grabId!).execute();
    await completeDownload(result.grabId!, { "Arrival.2016.1080p.BluRay.x264-GRP.mkv": "arrival" });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("imported");
    const journal = await dbCtx.handle.db.selectFrom("import_plans").select("plan")
      .where("id", "=", imported.planId!).executeTakeFirstOrThrow();
    expect((JSON.parse(journal.plan) as { preserveSource: boolean }).preserveSource).toBe(true);
  });
  it("names prefetched dispatch metadata by its verified transport without changing its bytes", async () => {
    const added = vi.spyOn(fake, "add");
    for (const protocol of ["torrent", "usenet"] as const) {
      fake.capabilities.protocol = protocol;
      await dbCtx.handle.db.updateTable("indexers").set({ protocol: protocol === "usenet" ? "newznab" : "torznab" }).where("id", "=", indexerId).execute();
      const title = protocol === "torrent" ? "Prefetched Torrent" : "Prefetched Usenet";
      const movieId = await new MovieRepository(dbCtx.handle.db).create({ title, year: 2021, status: "released", minimumAvailability: "legacy_status" });
      const bytes = protocol === "torrent" ? buildTestTorrent().bytes : Buffer.from("<?xml version=\"1.0\"?><nzb></nzb>");
      releases = [release(`${title}.2021.1080p.WEB-DL.x264-GRP`, { protocol, infohash: null })];
      const dispatch = new AcquisitionOrchestrator({ ...orchestratorDependencies, fetchReleaseFile: async () => bytes });
      const result = await dispatch.acquire(`movie:${movieId}`, POLICY);
      expect(result, JSON.stringify(result)).toMatchObject({ grabbed: true });
      expect(added.mock.calls.at(-1)?.[2]).toMatchObject({ fileContent: bytes,
        fileName: expect.stringMatching(protocol === "usenet" ? /\.nzb$/ : /\.torrent$/) });
    }
  });
  it("FS069 occupied unknown-quality title blocks auto, RSS and direct manual dispatch", async () => {
    const movies = new MovieRepository(dbCtx.handle.db), movieId = await movies.create({ title: "Dune", year: 2021, status: "released", minimumAvailability: "legacy_status" }), edition = (await movies.get(movieId))!.editions[0]!.id;
    const old = await new FileAssetRepository(dbCtx.handle.db).upsertByPath({ path: path.join(tmp, "registered-unknown.mkv"), sizeBytes: 1024 }); await movies.attachFile(edition, old.id); await fixtureProtect("movie", movieId);
    releases = [release("Dune.2021.1080p.BluRay.x264-NEW")];
    expect((await orchestrator.acquire(`movie:${movieId}`, POLICY)).grabbed).toBe(false);
    expect((await orchestrator.acquire(`movie:${movieId}`, POLICY, { beforeGrab: async () => true, validateCurrentSetup: true, persistDelay: false })).reason).toBe("upgrade_protected");
    expect((await orchestrator.rssSyncOnce(POLICY)).grabbed).toBe(0);
    const source = releases[0]!, group = { key: "selected-fixture", title: source.title, sizeBytes: source.sizeBytes, infohash: source.infohash, bestSeeders: source.seeders, sources: [source] };
    const candidate = new DecisionEngine(dbCtx.handle.db).evaluate([group], { resourceRef: `movie:${movieId}`, domain: "movie", title: "Dune", year: 2021 }, POLICY)[0]!;
    expect(candidate.accepted).toBe(true);
    expect(await orchestrator.grab(candidate, [group], `movie:${movieId}`, await dbCtx.handle.db.selectFrom("indexers").selectAll().execute(), randomUUID())).toBeNull();
    expect(fake.added).toHaveLength(0); expect((await dbCtx.handle.db.selectFrom("grabs").selectAll().execute())[0]?.status).toBe("abandoned");
  });
  it("FS069 a pin committed while the final capability yields prevents external add with one mint", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({ title: "Dune", year: 2021, status: "released" }), edition = (await new MovieRepository(dbCtx.handle.db).get(movieId))!.editions[0]!.id;
    const asset = await new FileAssetRepository(dbCtx.handle.db).upsertByPath({ path: path.join(tmp, "registered-version.mkv"), sizeBytes: 1024 }); await new MovieRepository(dbCtx.handle.db).attachFile(edition, asset.id);
    const deps = (orchestrator as unknown as { deps: { acquisitionCapability: () => Promise<Awaited<ReturnType<typeof mintTestCapability>> | null> } }).deps; let mints = 0;
    deps.acquisitionCapability = async () => { mints++; await fixtureProtect("movie", movieId); return mintTestCapability("ACQUISITION", "test.dispatch", "normal"); };
    releases = [release("Dune.2021.1080p.BluRay.x264-NEW")]; const result = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(result.grabbed).toBe(false); expect(mints).toBe(1); expect(fake.added).toHaveLength(0);
  });
  it("FS069 protected missing Movie first fills through the real journal and then blocks upgrades", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({ title: "Dune", year: 2021, status: "released" }); await fixtureProtect("movie", movieId);
    releases = [release("Dune.2021.720p.WEBDL.x264-OLD")]; const first = await orchestrator.acquire(`movie:${movieId}`, POLICY); expect(first.grabbed).toBe(true);
    await completeDownload(first.grabId!, { "Dune.2021.720p.WEBDL.x264-OLD.mkv": "first-fill" }); expect((await orchestrator.importCompleted(first.grabId!)).status).toBe("imported");
    releases = [release("Dune.2021.1080p.BluRay.x264-NEW")]; expect((await orchestrator.acquire(`movie:${movieId}`, POLICY)).grabbed).toBe(false); expect(fake.added).toHaveLength(1);
    const marker = await dbCtx.handle.db.selectFrom("video_upgrade_history").select("state").where("grab_id", "=", first.grabId!).where("entry_kind", "=", "plan").executeTakeFirstOrThrow(); expect(marker.state).toBe("completed");
  });
  it("held audit capture cannot dispatch after the existing fresh intent guard is revoked", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({ title: "The Matrix", year: 1999, status: "released" });
    releases = [release("The.Matrix.1999.1080p.WEB-DL.x264-GRP")];
    let entered!: () => void, releaseAudit!: () => void, allowed = true;
    const ready = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { releaseAudit = resolve; });
    const original = videoHistoryAdmission.captureVideoUpgradeAdmission;
    const audit = vi.spyOn(videoHistoryAdmission, "captureVideoUpgradeAdmission").mockImplementationOnce(async (...args) => { entered(); await held; return original(...args); });
    try {
      const pending = orchestrator.acquire(`movie:${movieId}`, POLICY, { trigger: "auto", beforeGrab: async () => allowed });
      await ready; expect(fake.added).toHaveLength(0); allowed = false; releaseAudit();
      const result = await pending; expect(result.grabbed).toBe(false); expect(fake.added).toHaveLength(0);
      const grabs = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("resource_ref", "=", `movie:${movieId}`).execute();
      expect(grabs).toHaveLength(1); expect(grabs[0]!.status).toBe("abandoned");
      expect(await dbCtx.handle.db.selectFrom("video_upgrade_admissions").selectAll().where("record_kind", "=", "admission").execute()).toEqual([]);
    } finally { releaseAudit(); audit.mockRestore(); }
  });
  it("never dispatches a stale candidate after source transport evidence disappears", async () => {
    const source = release("The.Matrix.1999.1080p.WEB-DL.x264-GRP");
    const group = {
      key: "torrent|fixture", title: source.title, sizeBytes: source.sizeBytes,
      infohash: source.infohash, bestSeeders: source.seeders, sources: [source],
    };
    const candidate = new DecisionEngine(dbCtx.handle.db).evaluate([group], {
      resourceRef: "movie:fixture", domain: "movie", title: "The Matrix", year: 1999,
    }, POLICY)[0]!;
    expect(candidate.protocol).toBe("torrent");
    delete source.protocol; // old persisted feed JSON, or an altered source after evaluation
    const grab = await orchestrator.grab(candidate, [group], "movie:fixture", [], randomUUID());
    expect(grab).toBeNull();
    expect(fake.added).toHaveLength(0);
    expect(await dbCtx.handle.db.selectFrom("grabs").selectAll().execute()).toHaveLength(0);
  });
  it("honors an item exclusion before search, intent creation or client dispatch", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Never Acquire", year: 2026, status: "released" });
    await new AcquisitionExclusionRepository(dbCtx.handle.db).record({
      scopeType: "item",
      resourceRef: `movie:${movieId}`,
      title: "Never Acquire",
      reason: "operator decision",
    });
    releases = [release("Never.Acquire.2026.1080p.WEB-DL.x264-GRP")];
    const attemptsBefore = await dbCtx.handle.db.selectFrom("search_attempts").selectAll().execute();

    const result = await orchestrator.acquireItem(`movie:${movieId}`, POLICY);

    expect(result.perSlot[0]?.result.grabbed).toBe(false);
    expect(result.perSlot[0]?.result.reason).toMatch(/acquisition blocked: operator decision/);
    expect(fake.added).toHaveLength(0);
    expect(await dbCtx.handle.db.selectFrom("search_attempts").selectAll().execute()).toEqual(
      attemptsBefore
    );
    expect(
      await dbCtx.handle.db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "acquisition.blocked")
        .execute()
    ).toHaveLength(1);
  });

  it("fails closed before filesystem access when the reporting client has no contained mapping", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Mapped", year: 2026, status: "released" });
    releases = [release("Mapped.2026.1080p.WEB-DL.x264-GRP")];
    const acquired = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    const source = await completeDownload(acquired.grabId!, { "Mapped.2026.mkv": "media" });
    allowOutputMapping = false;

    const imported = await orchestrator.importCompleted(acquired.grabId!);
    expect(imported.status).toBe("needs_review");
    expect(imported.reason).toMatch(/import_path_blocked: mapping_unavailable/);
    expect(await dbCtx.handle.db.selectFrom("grabs").select(["status", "failure_reason"]).where("id", "=", acquired.grabId!).executeTakeFirstOrThrow())
      .toMatchObject({ status: "completed", failure_reason: expect.stringMatching(/^import_path_blocked:/) });
    expect(await dbCtx.handle.db.selectFrom("release_strikes").select("id").execute()).toEqual([]);
    expect(await blockedReleaseTitles(dbCtx.handle.db, `movie:${movieId}`)).toEqual(new Set());
    await expect(fsp.stat(source)).resolves.toBeDefined();
    allowOutputMapping = true;
    expect((await orchestrator.importCompleted(acquired.grabId!)).status).toBe("imported");
  });

  it("holds an unavailable completed source without burning the release, while an actual empty folder remains a content failure", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    for (const missing of [true, false]) {
      const title = missing ? "Unavailable" : "Empty";
      const movieId = await movies.create({ title, year: 2026, status: "released" });
      releases = [release(`${title}.2026.1080p.WEB-DL.x264-GRP`)];
      const acquired = await orchestrator.acquire(`movie:${movieId}`, POLICY);
      const source = await completeDownload(acquired.grabId!, {});
      if (missing) await fsp.rm(source, { recursive: true });
      const result = await orchestrator.importCompleted(acquired.grabId!);
      expect(result.status).toBe(missing ? "needs_review" : "failed");
      expect((await dbCtx.handle.db.selectFrom("grabs").select("status").where("id", "=", acquired.grabId!).executeTakeFirstOrThrow()).status)
        .toBe(missing ? "completed" : "failed");
      expect((await blockedReleaseTitles(dbCtx.handle.db, `movie:${movieId}`)).size).toBe(missing ? 0 : 1);
    }
  });

  it("unpacks an archive in staging, preserves it for seeding, then uses the normal journaled import", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Arrival", year: 2016, status: "released" });
    releases = [release("Arrival.2016.1080p.BluRay.x264-GRP")];
    const acquired = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    const archive = path.join(tmp, "downloads", "Arrival.2016.1080p.BluRay.x264-GRP.zip");
    const zip = new AdmZip();
    zip.addFile("Arrival.2016.1080p.BluRay.x264-GRP.mkv", Buffer.alloc(8_192, 7));
    zip.writeZip(archive);
    const archiveBefore = await fsp.readFile(archive);
    fake.complete(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .select("external_client_job_id")
          .where("id", "=", acquired.grabId!)
          .executeTakeFirstOrThrow()
      ).external_client_job_id!,
      archive
    );
    await poller.pollOnce();

    const imported = await orchestrator.importCompleted(acquired.grabId!);
    expect(imported.status).toBe("imported");
    expect(imported.importedFiles[0]).toContain("Arrival (2016)");
    expect(await fsp.readFile(archive)).toEqual(archiveBefore);
    expect(
      await dbCtx.handle.db
        .selectFrom("events")
        .select("type")
        .where("type", "=", "unpack.completed")
        .executeTakeFirst()
    ).toBeDefined();
    expect(await fsp.readdir(path.join(tmp, "staging", "unpack"))).toEqual([]);
  });

  it("fails an import CLOSED when the unpacked payload carries an executable (§30)", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Payload", year: 2024, status: "released" });
    releases = [release("Payload.2024.1080p.BluRay.x264-GRP")];
    const acquired = await orchestrator.acquire(`movie:${movieId}`, POLICY);

    // a real-world shape: legitimate media shipped alongside an executable
    const archive = path.join(tmp, "downloads", "Payload.2024.1080p.BluRay.x264-GRP.zip");
    const zip = new AdmZip();
    zip.addFile("Payload.2024.1080p.BluRay.x264-GRP.mkv", Buffer.alloc(8_192, 7));
    zip.addFile("Codec-Installer.exe", Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0, 0, 0, 0]));
    zip.writeZip(archive);
    const archiveBefore = await fsp.readFile(archive);

    fake.complete(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .select("external_client_job_id")
          .where("id", "=", acquired.grabId!)
          .executeTakeFirstOrThrow()
      ).external_client_job_id!,
      archive
    );
    await poller.pollOnce();

    const imported = await orchestrator.importCompleted(acquired.grabId!);
    // the WHOLE payload is refused — the .mkv is not cherry-picked out of it
    expect(imported.status).toBe("failed");
    expect(imported.reason).toMatch(/unsafe_payload/);
    expect(imported.importedFiles).toEqual([]);
    expect(await fsp.readdir(path.join(tmp, "library", "movies")).catch(() => [])).toEqual([]);
    // the original payload is preserved as evidence, byte for byte
    expect(await fsp.readFile(archive)).toEqual(archiveBefore);
    // and the grab is marked failed so recovery can classify it
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .select(["status", "failure_reason"])
      .where("id", "=", acquired.grabId!)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("failed");
    expect(grab.failure_reason).toMatch(/denied payload/i);
  });

  it("monitoring → search → decision → grab → completion → journaled import → aggregate", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "The Matrix", year: 1999, status: "released" });
    releases = [
      release("The.Matrix.1999.1080p.BluRay.x264-RARBG"),
      release("The.Matrix.1999.CAM.x264-JUNK"), // rejected by quality
      release("Wrong.Movie.1999.1080p.BluRay-GRP"), // rejected by identity
    ];

    const result = await orchestrator.acquire(`movie:${movieId}`, POLICY, { trigger: "auto" });
    expect(result.grabbed).toBe(true);
    expect(result.winnerTitle).toContain("BluRay");

    // seed contract merged stricter-wins: indexer 1.5 vs user 2.0 → 2.0; time 60m
    const contract = await dbCtx.handle.db
      .selectFrom("seed_contracts")
      .selectAll()
      .where("grab_id", "=", result.grabId!)
      .executeTakeFirstOrThrow();
    expect(contract.min_ratio).toBe(2.0);
    expect(contract.min_seed_time_seconds).toBe(3600);

    await completeDownload(result.grabId!, {
      "The.Matrix.1999.1080p.BluRay.x264-RARBG.mkv": "movie-data",
    });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("imported");
    expect(imported.importedFiles[0]).toBe(
      path
        .join(
          tmp,
          "library",
          "movies",
          "The Matrix (1999)",
          "The Matrix (1999) - Bluray-1080p - RARBG.mkv"
        )
        .replace(/\\/g, "/")
    );

    // aggregate now owns the file; source still exists (seeding — hardlinked)
    const aggregate = (await movies.get(movieId))!;
    const files = aggregate.editions.flatMap((e) => e.files);
    expect(files).toHaveLength(1);
    const target = await statIdentity(files[0]!.path);
    expect(target.linkCount).toBeGreaterThanOrEqual(2);

    // one correlation id traces the whole chain (G02): search → decision → grab → import
    const trace = await events.list({
      correlationId: (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .select("correlation_id")
          .where("id", "=", result.grabId!)
          .executeTakeFirstOrThrow()
      ).correlation_id,
    });
    const types = trace.map((e) => e.type).sort();
    expect(types).toEqual(["decision.made", "grab.sent", "import.completed", "search.completed"]);

    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", result.grabId!)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("imported");
    expect(grab.import_plan_id).not.toBeNull();
  });

  it("canonical configured 720p to 1080p import captures durable positive history", async () => {
    const db = dbCtx.handle.db, movies = new MovieRepository(db), roots = new RootFolderRepository(db), profiles = new RepresentationProfileRepository(db);
    const rootId = await roots.create({ domain: "movie", path: path.join(tmp, "library", "movies"), label: "History fixture" });
    await db.insertInto("quality_profiles").values({ id: "qp-history", name: "History ladder", items: JSON.stringify(POLICY.allowedQualities), cutoff: POLICY.cutoff, upgrades_allowed: 1, min_format_score: 0, cutoff_format_score: null, format_scores: "{}", size_limits: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
    const profile = await profiles.create({ name: "History single slot", domain: "movie", slots: [{ key: "main", label: "Main", qualityProfileId: "qp-history", rootFolderId: rootId, clientTag: "main", required: true }] });
    const movieId = await movies.create({ title: "Dune", year: 2021, status: "released", representationProfileId: profile });
    const options = { validateCurrentSetup: true, representationSlotKey: "main", representationTag: "main" };
    releases = [release("Dune.2021.720p.WEBDL.x264-OLD")];
    const first = await orchestrator.acquire(`movie:${movieId}`, POLICY, options); expect(first.grabbed).toBe(true);
    await completeDownload(first.grabId!, { "Dune.2021.720p.WEBDL.x264-OLD.mkv": "old-quality" });
    expect((await orchestrator.importCompleted(first.grabId!)).status).toBe("imported");
    const old = (await movies.get(movieId))!.editions.flatMap(edition => edition.files).find(file => file.missing_since === null)!; expect(old.import_quality).toBe("WEBDL-720p");
    releases = [release("Dune.2021.1080p.BluRay.x264-NEW")];
    const next = await orchestrator.acquire(`movie:${movieId}`, POLICY, options); expect(next.grabbed).toBe(true);
    const admission = await db.selectFrom("video_upgrade_admissions").select("witness").where("grab_id", "=", next.grabId!).executeTakeFirstOrThrow(); expect(admission.witness).not.toBeNull();
    await completeDownload(next.grabId!, { "Dune.2021.1080p.BluRay.x264-NEW.mkv": "new-quality" });
    expect((await orchestrator.importCompleted(next.grabId!)).status).toBe("imported");
    const history = await db.selectFrom("video_upgrade_history").selectAll().where("grab_id", "=", next.grabId!).where("entry_kind", "=", "replacement").execute();
    const journalKeys = (await db.selectFrom("file_operations").select(["kind", "expected"]).where("plan_id", "=", history[0]!.plan_id).execute())
      .map(step => ({ kind: step.kind, expectedKeys: Object.keys(JSON.parse(step.expected)) }));
    expect(history).toHaveLength(1); expect(history[0]!.verdict, JSON.stringify({ completion: history[0]!.completion, journalKeys })).toBe("upgraded"); expect(history[0]!.state).toBe("completed");
    const proof = JSON.parse(history[0]!.completion!); expect(proof.verification).toBe("journal-recorded"); expect(proof.before.quality).toBe("WEBDL-720p"); expect(proof.after.quality).toBe("Bluray-1080p"); expect(proof.reason).toBe("quality_upgrade");
    expect(JSON.parse(history[0]!.preimage).old[0].id).toBe(old.id); expect(JSON.parse(history[0]!.preimage).old[0].quality).toBe("WEBDL-720p");
    const operations = await db.selectFrom("file_operations").selectAll().where("plan_id", "=", history[0]!.plan_id).execute(); const recycle = await db.selectFrom("recycle_items").selectAll().execute();
    expect((await orchestrator.importCompleted(next.grabId!)).status).toBe("imported");
    expect(await db.selectFrom("file_operations").selectAll().where("plan_id", "=", history[0]!.plan_id).execute()).toEqual(operations); expect(await db.selectFrom("recycle_items").selectAll().execute()).toEqual(recycle);
    await db.deleteFrom("events").execute(); await db.deleteFrom("decision_snapshots").execute(); expect(await db.selectFrom("video_upgrade_history").selectAll().where("id", "=", history[0]!.id).executeTakeFirst()).toEqual(history[0]);
  });
  it("upgrade replaces the old file through the recycle bin", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Dune", year: 2021 });

    // first acquisition at 720p
    releases = [release("Dune.2021.720p.WEBDL.x264-OLD")];
    const first = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    await completeDownload(first.grabId!, { "Dune.2021.720p.WEBDL.x264-OLD.mkv": "old-quality" });
    expect((await orchestrator.importCompleted(first.grabId!)).status).toBe("imported");
    const oldPath = (await movies.get(movieId))!.editions.flatMap((e) => e.files)[0]!.path;

    // upgrade pass: current quality is below cutoff → 1080p accepted
    releases = [release("Dune.2021.1080p.BluRay.x264-NEW")];
    const second = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(second.grabbed).toBe(true);
    await completeDownload(second.grabId!, {
      "Dune.2021.1080p.BluRay.x264-NEW.mkv": "new-quality!",
    });
    const imported = await orchestrator.importCompleted(second.grabId!);
    expect(imported.status).toBe("imported");
    expect(imported.replacedFiles).toEqual([oldPath]);

    const files = (await movies.get(movieId))!.editions.flatMap((e) => e.files);
    expect(files.filter((f) => f.missing_since === null)).toHaveLength(1);
    expect(files.find((f) => f.missing_since === null)!.path).toContain("Bluray-1080p");
    await expect(fsp.stat(oldPath)).rejects.toThrow(); // recycled away
    const recycled = await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute();
    expect(recycled).toHaveLength(1);
    expect(recycled[0]!.reason).toContain("upgrade");
    // Legacy direct acquire lacks an exact current-context witness: facts stay unconfirmed.
    const legacyHistory = await dbCtx.handle.db.selectFrom("video_upgrade_history").selectAll().where("grab_id", "=", second.grabId!).where("entry_kind", "=", "replacement").execute();
    expect(legacyHistory).toHaveLength(1); expect(legacyHistory[0]!.verdict).toBe("replacement_unconfirmed"); expect(JSON.parse(legacyHistory[0]!.completion!).before.quality).toBe("WEBDL-720p");

    // cutoff met now → further sidegrades rejected
    releases = [release("Dune.2021.1080p.WEBDL.x264-SIDE")];
    const third = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(third.grabbed).toBe(false);
  });

  it("a PROPER movie that lands on the same file name replaces the old file", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Dune", year: 2021 });
    releases = [release("Dune.2021.720p.WEB-DL.x264-GRP")];
    const first = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    await completeDownload(first.grabId!, { "Dune.2021.720p.WEB-DL.x264-GRP.mkv": "original" });
    const original = await orchestrator.importCompleted(first.grabId!);
    expect(original.status, original.reason ?? "").toBe("imported");
    const target = original.importedFiles[0]!;
    releases = [release("Dune.2021.PROPER.720p.WEB-DL.x264-GRP")];
    const proper = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(proper.grabbed, proper.reason ?? "").toBe(true);
    await completeDownload(proper.grabId!, { "Dune.2021.PROPER.720p.WEB-DL.x264-GRP.mkv": "proper" });
    const upgraded = await orchestrator.importCompleted(proper.grabId!);
    expect(upgraded.status, upgraded.reason ?? "").toBe("imported");
    expect(upgraded.importedFiles).toEqual([target]);
    expect(await fsp.readFile(target, "utf8")).toBe("proper".repeat(500));
    expect((await movies.get(movieId))!.editions.flatMap((e) => e.files).map((f) => f.path)).toEqual([target]);
    expect(await dbCtx.handle.db.selectFrom("recycle_items").select("original_path").execute()).toEqual([{ original_path: target }]);
  });

  it("C1 (deny-all/Safe Mode): upgrade-replace does NOT recycle the old file when destructive is disabled", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Sunshine", year: 2007 });

    releases = [release("Sunshine.2007.720p.WEBDL.x264-OLD")];
    const first = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    await completeDownload(first.grabId!, {
      "Sunshine.2007.720p.WEBDL.x264-OLD.mkv": "old-quality",
    });
    expect((await orchestrator.importCompleted(first.grabId!)).status).toBe("imported");
    const oldPath = (await movies.get(movieId))!.editions.flatMap((e) => e.files)[0]!.path;

    releases = [release("Sunshine.2007.1080p.BluRay.x264-NEW")];
    const second = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    await completeDownload(second.grabId!, { "Sunshine.2007.1080p.BluRay.x264-NEW.mkv": "new!" });
    // import WITH destructive disabled (Safe Mode / Observe) — the new file imports but the old is kept
    const imported = await orchestrator.importCompleted(second.grabId!, {
      allowDestructive: false,
    });
    expect(imported.status).toBe("imported");
    expect(imported.replacedFiles).toEqual([]); // nothing recycled
    await expect(fsp.stat(oldPath)).resolves.toBeDefined(); // old file still on disk
    const evs = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "upgrade.replace.suppressed")
      .execute();
    expect(evs.length).toBe(1);
  });

  it("R3 (FS↔DB truth): a failed recycle during upgrade keeps the old file tracked, not orphaned", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Arrival", year: 2016 });

    releases = [release("Arrival.2016.720p.WEBDL.x264-OLD")];
    const first = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    await completeDownload(first.grabId!, { "Arrival.2016.720p.WEBDL.x264-OLD.mkv": "old" });
    expect((await orchestrator.importCompleted(first.grabId!)).status).toBe("imported");
    const oldPath = (await movies.get(movieId))!.editions.flatMap((e) => e.files)[0]!.path;
    const oldAssetId = (await movies.get(movieId))!.editions.flatMap((e) => e.files)[0]!.id;

    // make the recycle bin fail for the upgrade swap (simulated disk/permission error)
    (orchestrator as unknown as { deps: { recycleBin: unknown } }).deps.recycleBin = {
      recycleFile: async () => {
        throw new Error("simulated recycle failure");
      },
    };

    releases = [release("Arrival.2016.1080p.BluRay.x264-NEW")];
    const second = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    await completeDownload(second.grabId!, { "Arrival.2016.1080p.BluRay.x264-NEW.mkv": "new!" });
    const imported = await orchestrator.importCompleted(second.grabId!);

    // the new file imported, but the un-recyclable old file is NOT reported replaced…
    expect(imported.status).toBe("imported");
    expect(imported.replacedFiles).toEqual([]);
    // …still exists on disk…
    await expect(fsp.stat(oldPath)).resolves.toBeDefined();
    // …and is STILL tracked in the DB (mapping intact, not marked missing) — no orphan
    const files = (await movies.get(movieId))!.editions.flatMap((e) => e.files);
    const oldStill = files.find((f) => f.id === oldAssetId);
    expect(oldStill).toBeDefined();
    expect(oldStill!.missing_since).toBeNull();
    // the failure was surfaced for reconciliation
    const evs = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "upgrade.replace.reconciliation_required")
      .execute();
    expect(evs.length).toBe(1);
  });

  it("C2 (proven rejection): the client explicitly refuses → terminal failed, retryable", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Sicario", year: 2015 });

    fake.failMode = "reject"; // the client responds and REFUSES — proves no download exists
    releases = [release("Sicario.2015.1080p.BluRay.x264-GRP")];
    const result = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(result.grabbed).toBe(false);
    expect(fake.added).toHaveLength(0);

    const grabs = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("resource_ref", "=", `movie:${movieId}`)
      .execute();
    expect(grabs).toHaveLength(1);
    expect(grabs[0]!.status).toBe("failed"); // proven rejection is terminal
    expect(grabs[0]!.failure_reason).toContain("client_rejected");

    // terminal & retryable: a different release grabs successfully
    fake.failMode = "none";
    releases = [release("Sicario.2015.1080p.WEBDL.x264-ALT")];
    const retry = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(retry.grabbed).toBe(true);
    expect(fake.added).toHaveLength(1);
  });

  it("C2 (unknown outcome): a transport error is NOT terminal — it stays reconcilable", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Arrival", year: 2016 });

    fake.failMode = "unknown"; // add() throws a transport error; the client MAY hold the download
    releases = [release("Arrival.2016.1080p.BluRay.x264-GRP")];
    await orchestrator.acquire(`movie:${movieId}`, POLICY);

    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("resource_ref", "=", `movie:${movieId}`)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("dispatch_unknown"); // NOT failed — outcome unknown
    expect(grab.failure_reason).toContain("dispatch_unknown");
    // no matching download exists at the client → poller proves absence after the grace window → fail
    await dbCtx.handle.db
      .updateTable("grabs")
      .set({ grabbed_at: new Date(Date.now() - 5 * 60_000).toISOString() })
      .where("id", "=", grab.id)
      .execute();
    const firstAbsence = await poller.pollOnce();
    // An old dispatch intent alone is not a repeated native absence observation.
    expect(firstAbsence.find((o) => o.grabId === grab.id)?.transition).toBe("none");
    expect((await dbCtx.handle.db.selectFrom("grabs").select("status").where("id", "=", grab.id).executeTakeFirstOrThrow()).status).toBe("dispatch_unknown");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const outcomes = await poller.pollOnce(); // second complete query, beyond the observation interval
    expect(outcomes.find((o) => o.grabId === grab.id)?.transition).toBe("failed");
    const after = await dbCtx.handle.db
      .selectFrom("grabs")
      .select(["status", "failure_reason"])
      .where("id", "=", grab.id)
      .executeTakeFirstOrThrow();
    expect(after.status).toBe("failed");
    // V3-H9: the grab's infohash was known, and a complete client query definitively lacked it →
    // proven absent by external id (safe to retry), not a title/time guess.
    expect(after.failure_reason).toBe("proven_absent_by_external_id");
  });

  it("FE082 default (setting off): a failing connection test changes nothing — the grab dispatches", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({ title: "Dune", year: 2021 });
    fake.connectionOk = false;
    releases = [release("Dune.2021.1080p.BluRay.x264-GRP")];
    const result = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(result.grabbed).toBe(true);
    expect(fake.added).toHaveLength(1);
    expect(await dbCtx.handle.db.selectFrom("held_grabs").selectAll().execute()).toHaveLength(0);
  });

  it("FE082 opt-in: a client that does not answer holds the grab without calling add()", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({ title: "Tenet", year: 2020 });
    await dbCtx.handle.db.insertInto("app_settings").values({ key: "acquisition.holdGrabsWhileClientDown", value: "1", updated_at: new Date().toISOString() }).execute();
    fake.connectionOk = false;
    releases = [release("Tenet.2020.1080p.BluRay.x264-GRP")];
    const held = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(held.grabbed).toBe(false);
    expect(fake.added).toHaveLength(0);
    const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("resource_ref", "=", `movie:${movieId}`).executeTakeFirstOrThrow();
    expect(grab).toMatchObject({ status: "abandoned", failure_reason: "held_client_unavailable" });
    const rows = await dbCtx.handle.db.selectFrom("held_grabs").selectAll().execute();
    expect(rows).toEqual([expect.objectContaining({ resource_ref: `movie:${movieId}`, status: "held", release_title: "Tenet.2020.1080p.BluRay.x264-GRP" })]);
    // abandoned (not failed): the release is not blocklisted and a later search may grab it
    fake.connectionOk = true;
    const retry = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(retry.grabbed).toBe(true);
    expect(fake.added).toHaveLength(1);
  });

  it("C2 (side effect then throw): client accepted, response lost → ADOPTED, never duplicate-added", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Prisoners", year: 2013 });

    fake.failMode = "sideEffectThenThrow"; // client ACCEPTS the download, then the response disappears
    releases = [release("Prisoners.2013.1080p.BluRay.x264-GRP")];
    await orchestrator.acquire(`movie:${movieId}`, POLICY);

    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("resource_ref", "=", `movie:${movieId}`)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("dispatch_unknown");
    expect(fake.added).toHaveLength(1); // the client really did accept it

    // the reconciler finds the client's download and ADOPTS it — no second add
    const reconciled = await poller.pollOnce();
    expect(reconciled.find((o) => o.grabId === grab.id)?.transition).toBe("adopted");
    const after = await dbCtx.handle.db
      .selectFrom("grabs")
      .select(["status", "external_client_job_id"])
      .where("id", "=", grab.id)
      .executeTakeFirstOrThrow();
    expect(after.status).toBe("sent"); // continues normally
    expect(after.external_client_job_id).toBe(fake.added[0]!.externalId);
    expect(fake.added).toHaveLength(1); // NEVER a duplicate add
  });

  it("C2 (two concurrent workers): the same acquisition dispatches to the client exactly once", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Interstellar", year: 2014 });
    releases = [release("Interstellar.2014.1080p.BluRay.x264-GRP")]; // one release, same idempotency key

    // two workers race the same acquisition
    const [a, b] = await Promise.all([
      orchestrator.acquire(`movie:${movieId}`, POLICY),
      orchestrator.acquire(`movie:${movieId}`, POLICY),
    ]);

    expect(fake.added).toHaveLength(1); // exactly ONE external dispatch
    const grabs = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("resource_ref", "=", `movie:${movieId}`)
      .execute();
    expect(grabs).toHaveLength(1); // one logical grab (idempotency index)
    expect([a.grabId, b.grabId].filter(Boolean)).not.toHaveLength(0);
  });

  it("serializes different releases for the same canonical item and slot across parallel grab writers", async () => {
    const db = dbCtx.handle.db;
    const movieId = await new MovieRepository(db).create({ title: "Arrival", year: 2016, status: "released" });
    const resourceRef = `movie:${movieId}`;
    const target = await orchestrator.resolveTarget(resourceRef, null, POLICY);
    const indexers = await db.selectFrom("indexers").selectAll().execute();
    const prepared = [];
    for (const title of ["Arrival.2016.1080p.WEB-DL.x264-ONE", "Arrival.2016.1080p.BluRay.x264-TWO"]) {
      const source = release(title);
      const group = { key: source.infohash!, title, infohash: source.infohash, sizeBytes: source.sizeBytes,
        bestSeeders: source.seeders, sources: [source] };
      const decision = await new DecisionEngine(db).decide([group], target!.target, POLICY);
      expect(decision.winner).not.toBeNull();
      prepared.push({ group, winner: decision.winner! });
    }
    const results = await Promise.all(prepared.map(({ winner, group }) =>
      orchestrator.grab(winner, [group], resourceRef, indexers, randomUUID())));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(fake.added).toHaveLength(1);
    expect(await db.selectFrom("grabs").select("id").where("resource_ref", "=", resourceRef).execute()).toHaveLength(1);
    releases = [release("Arrival.2016.1080p.BluRay.x264-THREE")];
    const manual = await orchestrator.acquire(resourceRef, POLICY, { trigger: "interactive" });
    expect(manual).toMatchObject({ grabbed: false, reason: "already downloading this item and representation" });
    const rss = await orchestrator.rssSyncOnce(POLICY);
    expect(rss.grabbed).toBe(0);
    expect(rss.skipped.some((skip) => skip.reason.includes("already downloading"))).toBe(true);
    expect(fake.added).toHaveLength(1);
    for (const status of ["completed", "reconciliation_required"] as const) {
      await db.updateTable("grabs").set({ status }).where("resource_ref", "=", resourceRef).execute();
      expect((await orchestrator.acquire(resourceRef, POLICY)).grabbed).toBe(false);
    }
    expect(fake.added).toHaveLength(1);
  });

  it("holds a tag-only legacy grab whose old alias cannot prove a different canonical slot", async () => {
    const db = dbCtx.handle.db;
    const movieId = await new MovieRepository(db).create({ title: "Arrival", year: 2016, status: "released" });
    const resourceRef = `movie:${movieId}`;
    releases = [release("Arrival.2016.1080p.WEB-DL.x264-OLD")];
    expect((await orchestrator.acquire(resourceRef, POLICY)).grabbed).toBe(true);
    await db.updateTable("grabs").set({ representation_slot: "retired-client-alias", representation_slot_key: null,
      representation_slot_id: null }).where("resource_ref", "=", resourceRef).execute();
    const source = release("Arrival.2016.1080p.BluRay.x264-NEW");
    const group = { key: source.infohash!, title: source.title, infohash: source.infohash, sizeBytes: source.sizeBytes,
      bestSeeders: source.seeders, sources: [source] };
    const target = await orchestrator.resolveTarget(resourceRef, null, POLICY);
    const decision = await new DecisionEngine(db).decide([group], target!.target, POLICY);
    expect(decision.winner).not.toBeNull();
    expect(await orchestrator.grab(decision.winner!, [group], resourceRef,
      await db.selectFrom("indexers").selectAll().execute(), randomUUID(), "hd", { representationSlotKey: "1080p" })).toBeNull();
    expect(fake.added).toHaveLength(1);
    expect(await db.selectFrom("grabs").select("id").where("resource_ref", "=", resourceRef).execute()).toHaveLength(1);
  });

  it("C2 (crash before add): a `pending` intent with no client job is proven-absent and freed", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Tenet", year: 2020 });
    // simulate a crash AFTER the intent row was written but BEFORE the client was called: a bare
    // `pending` grab, and the client never received anything.
    await dbCtx.handle.db
      .insertInto("grabs")
      .values({
        id: "crash-pending",
        release_title: "Tenet.2020.1080p",
        resource_ref: `movie:${movieId}`,
        indexer_id: null,
        download_client_id: (
          await dbCtx.handle.db
            .selectFrom("download_clients")
            .select("id")
            .executeTakeFirstOrThrow()
        ).id,
        external_client_job_id: null,
        status: "pending",
        grabbed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        completed_at: null,
        import_plan_id: null,
        correlation_id: "c",
        stall_strikes: null,
        last_progress: null,
        last_progress_at: null,
        failure_reason: null,
        output_path: null,
        representation_slot: null,
        idempotency_key: "crash-key",
      })
      .execute();
    expect(fake.added).toHaveLength(0);
    const outcomes = await poller.pollOnce();
    expect(outcomes.find((o) => o.grabId === "crash-pending")?.transition).toBe("failed"); // proven absent
    const row = await dbCtx.handle.db
      .selectFrom("grabs")
      .select("status")
      .where("id", "=", "crash-pending")
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("failed"); // freed for a fresh retry; client was never called
  });

  it("C2 (retry while unknown): a retry during an unknown outcome does not add a second time", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    const movieId = await movies.create({ title: "Dunkirk", year: 2017 });

    fake.failMode = "sideEffectThenThrow";
    releases = [release("Dunkirk.2017.1080p.BluRay.x264-GRP")];
    await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(fake.added).toHaveLength(1);

    // a second acquire of the SAME release while the outcome is still unknown must NOT add again
    const again = await orchestrator.acquire(`movie:${movieId}`, POLICY);
    expect(fake.added).toHaveLength(1); // idempotency index blocked a second dispatch
    expect(again.grabbed).toBe(true); // it adopts/deduplicates the existing in-flight intent
  });
});

describe("series vertical slices", () => {
  it.each(["matching", "mismatched", "ambiguous"] as const)(
    "checks a prefetched episode magnet against the selected torrent identity (%s)",
    async (identity) => {
      const { seriesId, episodeIds } = await makeSeries();
      const reference = `episode:${episodeIds[0]}`;
      const infohash = "a".repeat(40);
      const wrongHash = "b".repeat(40);
      const candidate = release("The.Office.S01E01.1080p.WEB-DL-GRP", {
        categories: [5000],
        infohash,
      });
      releases = [candidate];
      const magnet = `magnet:?xt=urn:btih:${identity === "mismatched" ? wrongHash : infohash}&dn=Episode` +
        (identity === "ambiguous" ? `&xt=urn:btih:${wrongHash}` : "");
      const clientAdd = vi.spyOn(fake, "add");
      const fetchReleaseFile = vi.fn(async () => ({ magnetUrl: magnet }));
      const dispatch = new AcquisitionOrchestrator({ ...orchestratorDependencies, fetchReleaseFile });

      const result = await dispatch.acquire(reference, POLICY);
      expect(fetchReleaseFile).toHaveBeenCalledWith(candidate.downloadUrl, {
        captureMagnet: true,
        indexerId: candidate.indexerId,
      });
      if (identity !== "matching") {
        expect(result.grabbed).toBe(false);
        expect(clientAdd).not.toHaveBeenCalled();
        return;
      }

      expect(result.grabbed).toBe(true);
      expect(clientAdd).toHaveBeenCalledTimes(1);
      expect(clientAdd.mock.calls[0]?.[2]).toMatchObject({ url: magnet });
      await completeDownload(result.grabId!, { [`${candidate.title}.mkv`]: "one episode from a redirect" });
      expect((await dispatch.importCompleted(result.grabId!)).status).toBe("imported");
      const series = await new SeriesRepository(dbCtx.handle.db).get(seriesId);
      expect(series!.seasons[0]!.episodes.map((episode) => episode.files.length)).toEqual([1, 0, 0]);
    }
  );

  it.each([true, false])("only tries another episode release after a proven provider fetch rejection (%s)", async (proven) => {
    const { seriesId, episodeIds } = await makeSeries();
    const reference = `episode:${episodeIds[0]}`;
    const rejected = release("The.Office.S01E01.1080p.WEB-DL-FIRST", { categories: [5000], seeders: 300 });
    const unsafe = release("The.Office.S01E01.1080p.WEB-DL-TRAP.scr", { categories: [5000], seeders: 200 });
    const next = release("The.Office.S01E01.1080p.WEB-DL-SECOND", { categories: [5000], seeders: 100 });
    releases = [rejected, unsafe, next];
    const add = fake.add.bind(fake);
    const dispatch = vi.spyOn(fake, "add");
    dispatch.mockRejectedValueOnce(proven
      ? new DownloadDispatchRejected("provider could not supply the torrent", "provider-fetch")
      : new Error("response was lost"));
    dispatch.mockImplementation(add);

    const result = await orchestrator.acquire(reference, POLICY);
    expect(result).toMatchObject({
      grabbed: true,
      winnerTitle: proven ? next.title : rejected.title,
    });
    expect(dispatch.mock.calls.map((call) => call[2].releaseTitle)).toEqual(proven
      ? [rejected.title, next.title]
      : [rejected.title]);
    const rows = await dbCtx.handle.db.selectFrom("grabs").select("status")
      .where("resource_ref", "=", reference).execute();
    expect(rows.map((row) => row.status).sort()).toEqual(proven
      ? ["failed", "sent"]
      : ["dispatch_unknown"]);
    if (proven) {
      await completeDownload(result.grabId!, { [`${next.title}.mkv`]: "one reviewed episode" });
      const imported = await orchestrator.importCompleted(result.grabId!);
      expect(imported.status).toBe("imported");
      expect(imported.importedFiles).toEqual([expect.stringContaining("S01E01")]);
      const series = await new SeriesRepository(dbCtx.handle.db).get(seriesId);
      expect(series!.seasons[0]!.episodes.map((episode) => episode.files.length)).toEqual([1, 0, 0]);
    }
  });
  it("FS069 legacy multi-season grab first fills through the real journal under protection", async () => {
    const { seriesId, episodeIds } = await makeSeries(); await fixtureProtect("series", seriesId);
    releases = [release("The.Office.S01.1080p.WEB-DL-PACK", { categories: [5000] })]; const acquired = await orchestrator.acquire(`season:${seriesId}:1`, POLICY); expect(acquired.grabbed).toBe(true);
    await completeDownload(acquired.grabId!, { "The.Office.S01E01.1080p.WEB-DL-PACK.mkv": "compatibility-first-fill" });
    // Persisted compatibility identity: no new multi-season search contract is introduced.
    await dbCtx.handle.db.updateTable("grabs").set({ resource_ref: `seasons:${seriesId}:1,2` }).where("id", "=", acquired.grabId!).execute();
    const result = await orchestrator.importCompleted(acquired.grabId!); expect(result.status).toBe("imported"); expect(result.importedFiles).toHaveLength(1);
    const marker = await dbCtx.handle.db.selectFrom("video_upgrade_history").selectAll().where("grab_id", "=", acquired.grabId!).where("entry_kind", "=", "plan").executeTakeFirstOrThrow(); expect(marker.state).toBe("completed"); expect(marker.parent_id).toBe(seriesId);
    expect((await new SeriesRepository(dbCtx.handle.db).get(seriesId))!.seasons.flatMap(season => season.episodes).find(episode => episode.identityId === episodeIds[0])!.files).toHaveLength(1);
  });
  it("FS069 legacy complete-series grab requires review before any journal or placement", async () => {
    const { seriesId } = await makeSeries(); releases = [release("The.Office.S01.1080p.WEB-DL-PACK", { categories: [5000] })];
    const acquired = await orchestrator.acquire(`season:${seriesId}:1`, POLICY); expect(acquired.grabbed).toBe(true);
    await completeDownload(acquired.grabId!, { "The.Office.S01E01.1080p.WEB-DL-PACK.mkv": "legacy" });
    // Compatibility fixture: persisted donor/legacy entry, not a new supported acquisition contract.
    await dbCtx.handle.db.updateTable("grabs").set({ resource_ref: `series:${seriesId}` }).where("id", "=", acquired.grabId!).execute();
    const result = await orchestrator.importCompleted(acquired.grabId!); expect(result.status).toBe("needs_review"); expect(result.importedFiles).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]); expect(await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });
  for (const indivisible of [false, true]) it(`FS069 protected pack ${indivisible ? "mixed physical mapping requires review" : "imports only independent missing owners"}`, async () => {
    const { seriesId, episodeIds } = await makeSeries(), series = new SeriesRepository(dbCtx.handle.db);
    const old = await new FileAssetRepository(dbCtx.handle.db).upsertByPath({ path: path.join(tmp, "old-registered-episode.mkv"), sizeBytes: 1024 }); await series.mapFileToEpisodes(old.id, [episodeIds[0]!]); await fixtureProtect("series", seriesId);
    releases = [release("The.Office.S01.1080p.WEB-DL-PACK", { categories: [5000] })]; const acquired = await orchestrator.acquire(`season:${seriesId}:1`, POLICY); expect(acquired.grabbed).toBe(true);
    await completeDownload(acquired.grabId!, indivisible ? { "The.Office.S01E01E02.1080p.WEB-DL-PACK.mkv": "mixed" } : { "The.Office.S01E01.1080p.WEB-DL-PACK.mkv": "protected", "The.Office.S01E02.1080p.WEB-DL-PACK.mkv": "missing" });
    const result = await orchestrator.importCompleted(acquired.grabId!); expect(result.status).toBe(indivisible ? "needs_review" : "imported");
    const aggregate = await series.get(seriesId), episodes = aggregate!.seasons.flatMap(season => season.episodes);
    expect(episodes.find(episode => episode.identityId === episodeIds[0])!.files.map(file => file.id)).toEqual([old.id]);
    expect(episodes.find(episode => episode.identityId === episodeIds[1])!.files).toHaveLength(indivisible ? 0 : 1);
    expect(await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    if (indivisible) expect(await dbCtx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    else expect(result.importedFiles).toHaveLength(1);
  });
  async function makeSeries(
    options: { anime?: boolean; daily?: boolean } = {}
  ): Promise<{ seriesId: string; episodeIds: string[] }> {
    const series = new SeriesRepository(dbCtx.handle.db);
    const seriesId = await series.create({
      title: options.anime ? "One Piece" : options.daily ? "The Daily Show" : "The Office",
      year: 2005,
    });
    await series.addSeason(seriesId, 1);
    const episodeIds: string[] = [];
    for (let e = 1; e <= 3; e++) {
      episodeIds.push(
        await series.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: e,
          title: `Episode ${e}`,
          ...(options.anime ? { absoluteNumber: 1070 + e } : {}),
          ...(options.daily ? { airDate: `2024-03-1${e + 4}` } : {}),
        })
      );
    }
    return { seriesId, episodeIds };
  }

  async function providerDvdSelection(seriesId: string, episodeIds: string[]) {
    const db = dbCtx.handle.db;
    await new IdentityRepository(db).setExternalAlias(seriesId, { provider: "tmdb", namespace: "series", value: "2316" });
    const revision = randomUUID(), now = nowIso();
    for (const [index, episodeId] of episodeIds.entries()) await bindTmdbEpisodeOrderIdentity(db, { seriesId, episodeId, tmdbSeriesId: "2316", providerEpisodeId: String(101+index), season: 1, episode: index+1 }, async () => undefined);
    await db.insertInto("series_episode_order_selections").values({ series_identity_id: seriesId, kind: "dvd", provider: "tmdb", provider_order_id: "provider-dvd", provider_series_id: "2316", revision, catalog_revision: "fixture", provider_revision: "fixture", selected_by: null, updated_at: now }).execute();
    await db.insertInto("series_episode_order_members").values(episodeIds.map((id,index) => ({series_identity_id: seriesId, episode_identity_id: id, provider_episode_id: String(101+index), canonical_season: 1, canonical_episode: index+1, ordered_season: 1, ordered_episode: [2,1,3][index]!, absolute_number: null}))).execute();
    return revision;
  }
  for (const outcome of ["current", "changed", "wrong-file"] as const) it(`FS106 provider DVD acquisition/import preserves canonical identity (${outcome})`, async () => {
    const { seriesId, episodeIds } = await makeSeries();
    const revision = await providerDvdSelection(seriesId, episodeIds);
    const target = await orchestrator.resolveTarget(`episode:${episodeIds[0]}`, null, POLICY);
    expect(target).toMatchObject({ intent: { season: 1, episode: 2 }, target: { episodeOrderMode: "dvd", episodeOrderRevision: revision, season: 1, episode: 2 } });
    releases = [release("The.Office.S01E02.1080p.WEB-DL.x264-DVD", { categories: [5000] })];
    const acquired = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    expect(acquired.grabbed).toBe(true);
    expect((await dbCtx.handle.db.selectFrom("grabs").select("episode_order_revision").where("id", "=", acquired.grabId!).executeTakeFirstOrThrow()).episode_order_revision).toBe(revision);
    if (outcome === "changed") await dbCtx.handle.db.updateTable("series_episode_order_selections").set({ revision: randomUUID() }).where("series_identity_id", "=", seriesId).execute();
    await completeDownload(acquired.grabId!, { [`The.Office.S01E0${outcome === "wrong-file" ? 1 : 2}.1080p.WEB-DL.x264-DVD.mkv`]: "actual canonical first episode bytes" });
    const imported = await orchestrator.importCompleted(acquired.grabId!);
    expect(imported.status).toBe(outcome === "current" ? "imported" : "needs_review");
    const aggregate = (await new SeriesRepository(dbCtx.handle.db).get(seriesId))!;
    expect(aggregate.seasons[0]!.episodes.map(episode => [episode.episodeNumber, episode.files.length])).toEqual([[1,outcome === "current" ? 1 : 0],[2,0],[3,0]]);
    if (outcome === "current") expect(imported.importedFiles[0]).toContain("S01E02");
    else expect(await dbCtx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  });
  for (const mode of ["dvd", "absolute"] as const) it(`FS106 RSS ${mode} order resolves provider members before acquisition and import`, async () => {
    const { seriesId, episodeIds } = await makeSeries({ anime: mode === "absolute" });
    await providerDvdSelection(seriesId, episodeIds);
    if (mode === "absolute") {
      await dbCtx.handle.db.updateTable("series_episode_order_members").set({ ordered_season: null, ordered_episode: sql<number>`ordered_episode + 10`, absolute_number: sql<number>`ordered_episode + 10` }).where("series_identity_id", "=", seriesId).execute();
      await dbCtx.handle.db.updateTable("series_episode_order_selections").set({ kind: "absolute" }).where("series_identity_id", "=", seriesId).execute();
    }
    const title = mode === "dvd" ? "The.Office.S01E02.1080p.WEB-DL.x264-DVD" : "[SubsPlease] One Piece - 012 (1080p WEB-DL) [ABCD1234]";
    releases = [release(title, { categories: [mode === "dvd" ? 5000 : 5070] })];
    const report = await orchestrator.rssSyncOnce(POLICY);
    expect(report.grabbed, JSON.stringify(report)).toBe(1);
    const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    expect(grab.resource_ref).toBe(`episode:${episodeIds[0]}`);
    await completeDownload(grab.id, { [`${title}.mkv`]: "provider-mapped canonical first" });
    const result = await orchestrator.importCompleted(grab.id);
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.importedFiles[0]).toContain(mode === "dvd" ? "S01E02" : "12");
    const rows = (await new SeriesRepository(dbCtx.handle.db).get(seriesId))!.seasons[0]!.episodes;
    expect(rows.map(episode => [episode.episodeNumber,episode.files.length])).toEqual([[1,1],[2,0],[3,0]]);
    if (mode === "absolute") expect(rows[0]!.absoluteNumber).toBe(1071);
  });

  it("season pack: files map to their episodes; samples and extras are never guessed", async () => {
    const { seriesId } = await makeSeries();
    releases = [release("The.Office.S01.COMPLETE.1080p.WEB-DL.x264-PACK", { categories: [5000] })];
    const result = await orchestrator.acquire(`season:${seriesId}:1`, POLICY);
    expect(result.grabbed).toBe(true);

    await completeDownload(result.grabId!, {
      "The.Office.S01E01.1080p.WEB-DL.x264-PACK.mkv": "e1",
      "The.Office.S01E02.1080p.WEB-DL.x264-PACK.mkv": "e2",
      "The.Office.S01E03.1080p.WEB-DL.x264-PACK.mkv": "e3",
      "The.Office.S01E01.Sample.mkv": "sample", // skipped
    });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("imported");
    expect(imported.importedFiles).toHaveLength(3);
    expect(imported.importedFiles[0]).toContain("Season 01");

    const aggregate = (await new SeriesRepository(dbCtx.handle.db).get(seriesId))!;
    for (const episode of aggregate.seasons[0]!.episodes) {
      expect(episode.files).toHaveLength(1);
    }
  });

  it("multi-episode file satisfies both episodes with one physical file", async () => {
    const { seriesId, episodeIds } = await makeSeries();
    releases = [release("The.Office.S01E01E02.1080p.WEB-DL.x264-DUO", { categories: [5000] })];
    const result = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    await completeDownload(result.grabId!, {
      "The.Office.S01E01E02.1080p.WEB-DL.x264-DUO.mkv": "double",
    });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("imported");
    expect(imported.importedFiles).toHaveLength(1);
    expect(imported.importedFiles[0]).toContain("S01E01-E02");

    const aggregate = (await new SeriesRepository(dbCtx.handle.db).get(seriesId))!;
    const [e1, e2, e3] = aggregate.seasons[0]!.episodes;
    expect(e1!.files[0]!.id).toBe(e2!.files[0]!.id); // same asset satisfies both
    expect(e3!.files).toHaveLength(0);
  });

  it("daily episodes map by air date", async () => {
    const { seriesId, episodeIds } = await makeSeries({ daily: true });
    void seriesId;
    releases = [release("The.Daily.Show.2024.03.16.720p.HDTV.x264-TV", { categories: [5000] })];
    const result = await orchestrator.acquire(`episode:${episodeIds[1]}`, POLICY); // ep2 = 2024-03-16
    await completeDownload(result.grabId!, {
      "The.Daily.Show.2024.03.16.720p.HDTV.x264-TV.mkv": "daily",
    });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("imported");
    expect(imported.importedFiles[0]).toContain("2024-03-16");
  });

  it("an interrupted multi-file move resumes its own journal and attaches every file", async () => {
    const db = dbCtx.handle.db;
    const { seriesId } = await makeSeries();
    releases = [release("The.Office.S01.1080p.WEB-DL.x264-MOVE", { categories: [5000] })];
    const result = await orchestrator.acquire(`season:${seriesId}:1`, POLICY);
    expect(result.grabbed, result.reason ?? "").toBe(true);
    // a usenet download: the import moves the files instead of keeping them for seeding
    await db.deleteFrom("seed_contracts").where("grab_id", "=", result.grabId!).execute();
    fake.capabilities.protocol = "usenet";
    const names = [1, 2, 3].map((e) => `The.Office.S01E0${e}.1080p.WEB-DL.x264-MOVE.mkv`);
    const outDir = await completeDownload(result.grabId!, Object.fromEntries(names.map((name) => [name, name])));
    const moving = { preferHardlink: false, allowReflink: false, allowMove: true };
    const stop = new AbortController();
    let secondTargetChecks = 0;
    const stopping = new AcquisitionOrchestrator({
      ...orchestratorDependencies,
      importPolicy: moving,
      // planning checks each target once; the executor checks it again right before placing it
      verifyTarget: async (target) => {
        if (target.includes("S01E02") && ++secondTargetChecks === 2) stop.abort(new Error("engine stopping"));
        return true;
      },
    });
    await expect(stopping.importCompleted(result.grabId!, { signal: stop.signal })).rejects.toThrow("engine stopping");
    await expect(fsp.stat(path.join(outDir, names[0]!))).rejects.toThrow(); // moved before the stop
    expect(await fsp.readFile(path.join(outDir, names[1]!), "utf8")).toBe(names[1]!.repeat(500));
    const resumed = await new AcquisitionOrchestrator({ ...orchestratorDependencies, importPolicy: moving })
      .importCompleted(result.grabId!);
    expect(resumed.status, resumed.reason ?? "").toBe("imported");
    expect(resumed.importedFiles).toHaveLength(3);
    for (const name of names) await expect(fsp.stat(path.join(outDir, name))).rejects.toThrow();
    const episodes = (await new SeriesRepository(db).get(seriesId))!.seasons[0]!.episodes;
    expect(episodes.map((episode) => episode.files.length)).toEqual([1, 1, 1]);
    expect((await db.selectFrom("grabs").select(["status", "import_plan_id"]).where("id", "=", result.grabId!).executeTakeFirstOrThrow()))
      .toEqual({ status: "imported", import_plan_id: resumed.planId });
    expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
  });

  it("a failed multi-file move is retryable and the retry resumes its own journal", async () => {
    const db = dbCtx.handle.db;
    const { seriesId } = await makeSeries();
    releases = [release("The.Office.S01.1080p.WEB-DL.x264-RETRY", { categories: [5000] })];
    const result = await orchestrator.acquire(`season:${seriesId}:1`, POLICY);
    expect(result.grabbed, result.reason ?? "").toBe(true);
    await db.deleteFrom("seed_contracts").where("grab_id", "=", result.grabId!).execute();
    fake.capabilities.protocol = "usenet";
    const names = [1, 2, 3].map((e) => `The.Office.S01E0${e}.1080p.WEB-DL.x264-RETRY.mkv`);
    const outDir = await completeDownload(result.grabId!, Object.fromEntries(names.map((name) => [name, name])));
    const moving = { preferHardlink: false, allowReflink: false, allowMove: true };
    let secondTargetChecks = 0;
    const failing = new AcquisitionOrchestrator({
      ...orchestratorDependencies,
      importPolicy: moving,
      verifyTarget: async (target) => {
        if (target.includes("S01E02") && ++secondTargetChecks === 2) throw new Error("library volume went away");
        return true;
      },
    });
    const failed = await failing.importCompleted(result.grabId!);
    expect(failed).toMatchObject({ status: "failed", retryable: true });
    await expect(fsp.stat(path.join(outDir, names[0]!))).rejects.toThrow(); // moved before the failure
    expect((await db.selectFrom("grabs").select("status").where("id", "=", result.grabId!).executeTakeFirstOrThrow()).status).toBe("completed");
    const retried = await new AcquisitionOrchestrator({ ...orchestratorDependencies, importPolicy: moving })
      .importCompleted(result.grabId!);
    expect(retried.status, retried.reason ?? "").toBe("imported");
    expect(retried.importedFiles).toHaveLength(3);
    const episodes = (await new SeriesRepository(db).get(seriesId))!.seasons[0]!.episodes;
    expect(episodes.map((episode) => episode.files.length)).toEqual([1, 1, 1]);
    expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
  });

  it("a PROPER that lands on the same file name replaces the old file through the recycle bin", async () => {
    const db = dbCtx.handle.db;
    const { seriesId, episodeIds } = await makeSeries();
    releases = [release("The.Office.S01E01.720p.WEB-DL.x264-GRP", { categories: [5000] })];
    const first = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    expect(first.grabbed, first.reason ?? "").toBe(true);
    await completeDownload(first.grabId!, { "The.Office.S01E01.720p.WEB-DL.x264-GRP.mkv": "original" });
    const original = await orchestrator.importCompleted(first.grabId!);
    expect(original.status, original.reason ?? "").toBe("imported");
    const target = original.importedFiles[0]!;

    releases = [release("The.Office.S01E01.PROPER.720p.WEB-DL.x264-GRP", { categories: [5000] })];
    const proper = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    expect(proper.grabbed, proper.reason ?? "").toBe(true);
    await completeDownload(proper.grabId!, { "The.Office.S01E01.PROPER.720p.WEB-DL.x264-GRP.mkv": "proper" });
    const upgraded = await orchestrator.importCompleted(proper.grabId!);
    expect(upgraded.status, upgraded.reason ?? "").toBe("imported");
    expect(upgraded.importedFiles).toEqual([target]);
    expect(upgraded.replacedFiles).toEqual([target]);
    expect(await fsp.readFile(target, "utf8")).toBe("proper".repeat(500));
    const recycled = await db.selectFrom("recycle_items").select(["original_path", "reason", "restored_at"]).execute();
    expect(recycled).toEqual([{ original_path: target, reason: "replaced by upgrade: The.Office.S01E01.PROPER.720p.WEB-DL.x264-GRP", restored_at: null }]);
    const episode = (await new SeriesRepository(db).get(seriesId))!.seasons[0]!.episodes[0]!;
    expect(episode.files.map((file) => file.path)).toEqual([target]);
    expect((await db.selectFrom("grabs").select("status").where("id", "=", proper.grabId!).executeTakeFirstOrThrow()).status).toBe("imported");
  });

  it("a same-path upgrade stopped after recycling gets the old file back when a later attempt fails", async () => {
    const db = dbCtx.handle.db;
    const { episodeIds } = await makeSeries();
    releases = [release("The.Office.S01E01.720p.WEB-DL.x264-GRP", { categories: [5000] })];
    const first = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    expect(first.grabbed, first.reason ?? "").toBe(true);
    await completeDownload(first.grabId!, { "The.Office.S01E01.720p.WEB-DL.x264-GRP.mkv": "original" });
    const original = await orchestrator.importCompleted(first.grabId!);
    expect(original.status, original.reason ?? "").toBe("imported");
    const target = original.importedFiles[0]!;

    releases = [release("The.Office.S01E01.PROPER.720p.WEB-DL.x264-GRP", { categories: [5000] })];
    const proper = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    expect(proper.grabbed, proper.reason ?? "").toBe(true);
    await completeDownload(proper.grabId!, { "The.Office.S01E01.PROPER.720p.WEB-DL.x264-GRP.mkv": "proper" });
    // planning checks the target once, the executor again before placing it
    const stop = new AbortController();
    let stopChecks = 0;
    const stopping = new AcquisitionOrchestrator({
      ...orchestratorDependencies,
      verifyTarget: async (checked) => {
        if (checked === target && ++stopChecks === 2) stop.abort(new Error("engine stopping"));
        return true;
      },
    });
    await expect(stopping.importCompleted(proper.grabId!, { signal: stop.signal })).rejects.toThrow("engine stopping");
    await expect(fsp.stat(target)).rejects.toThrow(); // recycled, the new file not placed yet

    let failChecks = 0;
    const failing = new AcquisitionOrchestrator({
      ...orchestratorDependencies,
      verifyTarget: async (checked) => {
        if (checked === target && ++failChecks === 2) throw new Error("library volume went away");
        return true;
      },
    });
    const failed = await failing.importCompleted(proper.grabId!);
    expect(failed.status).toBe("failed");
    expect(await fsp.readFile(target, "utf8")).toBe("original".repeat(500));
    const recycled = await db.selectFrom("recycle_items").select(["original_path", "restored_at"]).execute();
    expect(recycled).toHaveLength(1);
    expect(recycled[0]!.original_path).toBe(target);
    expect(recycled[0]!.restored_at).not.toBeNull();
  });

  it("a season pack fills the missing episode and keeps the better files of the others", async () => {
    const db = dbCtx.handle.db;
    const series = new SeriesRepository(db);
    const seriesId = await series.create({ title: "The Wire", year: 2002 });
    await series.addSeason(seriesId, 1);
    const assets = new FileAssetRepository(db);
    const existing: string[] = [];
    for (let e = 1; e <= 10; e++) {
      const episodeId = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: e, title: `Episode ${e}` });
      if (e === 10) continue;
      const file = path.join(tmp, "library", "tv", "The Wire (2002)", "Season 01", `The Wire - S01E${String(e).padStart(2, "0")} - Episode ${e} - Remux-1080p.mkv`);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, "remux");
      const asset = await assets.upsertByPath({ path: file, sizeBytes: 5 });
      await db.updateTable("file_assets").set({ import_quality: "Remux-1080p" }).where("id", "=", asset.id).execute();
      await series.mapFileToEpisodes(asset.id, [episodeId]);
      existing.push(file);
    }
    releases = [release("The.Wire.S01.720p.WEB-DL.x264-PACK", { categories: [5000] })];
    const result = await orchestrator.acquire(`season:${seriesId}:1`, POLICY);
    expect(result.grabbed, result.reason ?? "").toBe(true);
    await completeDownload(result.grabId!, Object.fromEntries(Array.from({ length: 10 }, (_, i) =>
      [`The.Wire.S01E${String(i + 1).padStart(2, "0")}.720p.WEB-DL.x264-PACK.mkv`, `web-${i + 1}`])));
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status, imported.reason ?? "").toBe("imported");
    expect(imported.importedFiles).toHaveLength(1);
    expect(imported.importedFiles[0]).toContain("S01E10");
    expect(imported.replacedFiles).toEqual([]);
    for (const file of existing) expect(await fsp.readFile(file, "utf8")).toBe("remux");
    const episodes = (await series.get(seriesId))!.seasons[0]!.episodes;
    expect(episodes.map((episode) => episode.files.map((file) => file.path))).toEqual([
      ...existing.map((file) => [file]),
      [imported.importedFiles[0]],
    ]);
    expect(await db.selectFrom("events").select("id").where("type", "=", "import.pack_episode_skipped").execute()).toHaveLength(9);
    expect(await db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it("does not infer an anime release source from resolution and absolute numbering", async () => {
    const { episodeIds } = await makeSeries({ anime: true });
    releases = [release("[SubsPlease] One Piece - 1072 (1080p) [ABCD1234]", { categories: [5070] })];
    const result = await orchestrator.acquire(`episode:${episodeIds[1]}`, POLICY);
    expect(result.grabbed).toBe(false);
    expect(fake.added).toHaveLength(0);
  });

  it("RSS sync maps absolute-numbered anime releases to aired-order episodes", async () => {
    const db = dbCtx.handle.db;
    const { seriesId, episodeIds } = await makeSeries({ anime: true });
    // the scene numbers the third episode (provider absolute 1073) as 1234
    await db.insertInto("scene_mappings").values({ episode_identity_id: episodeIds[2]!, series_identity_id: seriesId, scene_season: null, scene_episode: null, scene_absolute: 1234, source: "fixture", fetched_at: nowIso() }).execute();
    releases = [
      release("[SubsPlease] One Piece - 1072 (1080p WEB-DL) [ABCD1234]", { categories: [5070] }),
      release("[SubsPlease] One Piece - 1234 (1080p WEB-DL) [EF567890]", { categories: [5070] }),
      release("[SubsPlease] One Piece - 1099 (1080p WEB-DL) [00000000]", { categories: [5070] }),
    ];
    const report = await orchestrator.rssSyncOnce(POLICY);
    expect(report.grabbed, JSON.stringify(report)).toBe(2);
    const refs = (await db.selectFrom("grabs").select("resource_ref").execute()).map((row) => row.resource_ref).sort();
    expect(refs).toEqual([`episode:${episodeIds[1]}`, `episode:${episodeIds[2]}`].sort());
    expect(report.skipped.filter((skip) => /multi-season/.test(skip.reason))).toEqual([]);
  });

  it("RSS sync refuses an absolute number that names two episodes", async () => {
    const db = dbCtx.handle.db;
    const { seriesId, episodeIds } = await makeSeries({ anime: true });
    // provider absolute 1072 is the second episode, but the scene calls the third episode 1072
    await db.insertInto("scene_mappings").values({ episode_identity_id: episodeIds[2]!, series_identity_id: seriesId, scene_season: null, scene_episode: null, scene_absolute: 1072, source: "fixture", fetched_at: nowIso() }).execute();
    releases = [release("[SubsPlease] One Piece - 1072 (1080p WEB-DL) [ABCD1234]", { categories: [5070] })];
    const report = await orchestrator.rssSyncOnce(POLICY);
    expect(report.grabbed).toBe(0);
    expect(report.skipped.map((skip) => skip.reason)).toContain(
      "ambiguous absolute episode number: it names more than one episode of the series"
    );
  });

  it("anime absolute numbering maps to the right episode with a known source", async () => {
    const { seriesId, episodeIds } = await makeSeries({ anime: true });
    void seriesId;
    releases = [
      release("[SubsPlease] One Piece - 1072 (1080p WEB-DL) [ABCD1234]", { categories: [5070] }),
    ];
    const result = await orchestrator.acquire(`episode:${episodeIds[1]}`, POLICY); // abs 1072
    expect(result.grabbed).toBe(true);
    await completeDownload(result.grabId!, {
      "[SubsPlease] One Piece - 1072 (1080p WEB-DL).mkv": "anime",
    });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("imported");
    expect(imported.importedFiles[0]).toContain("1072");

    const aggregate = (await new SeriesRepository(dbCtx.handle.db).get(
      episodeIds
        ? (
            await dbCtx.handle.db
              .selectFrom("episodes")
              .select("series_identity_id")
              .where("identity_id", "=", episodeIds[1]!)
              .executeTakeFirstOrThrow()
          ).series_identity_id
        : ""
    ))!;
    expect(aggregate.seasons[0]!.episodes[1]!.files).toHaveLength(1);
  });

  it("imports subtitle/NFO sidecars alongside their media file (M10 residual closed)", async () => {
    const { episodeIds } = await makeSeries();
    releases = [release("The.Office.S01E01.1080p.WEB-DL-SUBS", { categories: [5000] })];
    const result = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    await completeDownload(result.grabId!, {
      "The.Office.S01E01.1080p.WEB-DL-SUBS.mkv": "episode",
      "The.Office.S01E01.1080p.WEB-DL-SUBS.en.forced.srt": "subs",
      "The.Office.S01E01.1080p.WEB-DL-SUBS.nfo": "nfo",
      "unrelated-notes.srt": "orphan", // no matching media stem — stays at source
    });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("imported");
    const targetDir = path.join(tmp, "library", "tv", "The Office", "Season 01");
    const entries = await fsp.readdir(targetDir);
    expect(entries.some((e) => e.endsWith(".en.forced.srt"))).toBe(true);
    expect(entries.some((e) => e.endsWith(".nfo"))).toBe(true);
    expect(entries.some((e) => e.includes("unrelated"))).toBe(false); // never guessed into place
  });

  it("fails closed when the completed payload contains no media", async () => {
    const { episodeIds } = await makeSeries();
    releases = [release("The.Office.S01E01.1080p.WEB-DL-X", { categories: [5000] })];
    const result = await orchestrator.acquire(`episode:${episodeIds[0]}`, POLICY);
    await completeDownload(result.grabId!, { "readme.txt": "no media here" });
    const imported = await orchestrator.importCompleted(result.grabId!);
    expect(imported.status).toBe("failed");
    expect(imported.reason).toContain("no media files");
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", result.grabId!)
      .executeTakeFirstOrThrow();
    expect(grab.failure_reason).toContain("import_failure");
  });
});

describe("RSS sync (push-based acquisition)", () => {
  it("matches feed items to monitored targets, grabs through the normal pipeline, and is idempotent", async () => {
    const db = dbCtx.handle.db;
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Oppenheimer", year: 2023 });
    const series = new SeriesRepository(db);
    const seriesId = await series.create({ title: "Severance", year: 2022 });
    await series.addSeason(seriesId, 2);
    const episodeId = await series.addEpisode(seriesId, { seasonNumber: 2, episodeNumber: 3 });

    releases = [
      release("Oppenheimer.2023.1080p.WEBDL.x264-GRP"), // matches the movie
      release("Severance.S02E03.1080p.WEB-DL.x264-NTb", { categories: [5000] }), // matches the episode
      release("Some.Unmonitored.Film.2020.1080p.WEBRip-X"), // no library match
      release("Oppenheimer.2023.CAM.XviD-JUNK"), // matches but quality rejected
    ];

    const report = await orchestrator.rssSyncOnce(POLICY);
    expect(report.checked).toBe(4);
    expect(report.matched).toBe(3);
    expect(report.grabbed).toBe(2); // movie + episode; CAM rejected with a reason
    expect(
      report.skipped.some((s) => s.title.includes("CAM") && /quality|CAM|already downloading/i.test(s.reason))
    ).toBe(true);

    const grabs = await db.selectFrom("grabs").selectAll().execute();
    const refs = grabs.map((g) => g.resource_ref).sort();
    expect(refs).toEqual([`episode:${episodeId}`, `movie:${movieId}`].sort());

    // second sync: everything already grabbed — nothing duplicates
    const again = await orchestrator.rssSyncOnce(POLICY);
    expect(again.grabbed).toBe(0);
    expect(again.skipped.filter((s) => s.reason === "already grabbed").length).toBe(2);
    const grabCount = await db
      .selectFrom("grabs")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow();
    expect(Number(grabCount.n)).toBe(2);
  });
});

describe("FS073 upgrade payload admission budget", () => {
  it("reserves a proven configured upgrade, holds the next upgrade before indexer prefetch, and leaves first copies independent", async () => {
    const db = dbCtx.handle.db, at = nowIso(), root = await new RootFolderRepository(db).create({ domain: "movie", path: path.join(tmp, "library", "movies"), label: "Budget" });
    const profile = await new RepresentationProfileRepository(db).create({ name: "Budget fixture", domain: "movie", slots: [{ key: "hd", label: "HD", qualityProfileId: "qp-hd", rootFolderId: root, clientTag: "hd", required: true }] });
    const movies: string[] = [];
    for (const title of ["Budget First", "Budget Second", "Independent Missing"]) {
      const id = await new MovieRepository(db).create({ title, year: 2026, status: "released" }); movies.push(id);
      await db.updateTable("movies").set({ representation_profile_id: profile }).where("identity_id", "=", id).execute();
    }
    const acquire = async (index: number) => (await orchestrator.acquireItem(`movie:${movies[index]}`, POLICY, { trigger: "auto" })).perSlot[0]!.result;
    for (const [index, name] of ["Budget.First", "Budget.Second"].entries()) {
      releases = [release(`${name}.2026.1080p.WEB-DL.x264-OLD`, { sizeBytes: 30 })];
      const filled = await acquire(index); expect(filled.grabbed, filled.reason ?? "first fill").toBe(true);
      await completeDownload(filled.grabId!, { [`${name}.mkv`]: "disposable-baseline" });
      expect((await orchestrator.importCompleted(filled.grabId!)).status).toBe("imported");
    }
    for (const file of await db.selectFrom("file_assets").select(["id", "path"]).execute())
      await new OwnershipGraph(db).observeFile(file.path, { ownerKind: "library", ownerRef: file.id });
    await db.insertInto("app_settings").values({ key: "video.upgradeBudget", value: JSON.stringify({ weeklyLimitBytes: 70, enabledAt: at }), updated_at: at }).execute();
    releases = [release("Budget.First.2026.1080p.BluRay.x264-NEW", { sizeBytes: 60 })];
    const target = await orchestrator.resolveTarget(`movie:${movies[0]}`, "hd", POLICY);
    const source = releases[0]!, group = { key: "manual-no-proof", title: source.title, sizeBytes: source.sizeBytes, infohash: source.infohash, bestSeeders: source.seeders, sources: [source] };
    const manual = new DecisionEngine(db).evaluate([group], target!.target, { ...POLICY, cutoff: "Bluray-1080p" })[0]!;
    expect(manual.accepted).toBe(true);
    const rep = await db.selectFrom("movie_representations as r").innerJoin("movie_editions as e", "e.id", "r.edition_id").select("r.id").where("e.movie_identity_id", "=", movies[0]!).where("r.slot_key", "=", "hd").executeTakeFirstOrThrow();
    expect(await orchestrator.grab(manual, [group], `movie:${movies[0]}`, await db.selectFrom("indexers").selectAll().execute(), randomUUID(), "hd",
      { representationSlotId: rep.id, representationSlotKey: "hd" })).toBeNull();
    expect(fake.added).toHaveLength(2);
    const firstUpgrade = await acquire(0); expect(firstUpgrade.grabbed, firstUpgrade.reason ?? "upgrade").toBe(true);
    expect((await db.selectFrom("video_upgrade_budget_reservations").selectAll().execute())).toHaveLength(1);
    expect(await orchestrator.grab(manual, [group], `movie:${movies[0]}`, await db.selectFrom("indexers").selectAll().execute(), randomUUID(), "hd",
      { representationSlotId: rep.id, representationSlotKey: "hd" })).toBe(firstUpgrade.grabId);
    expect(fake.added).toHaveLength(3);
    releases = [release("Budget.Second.2026.1080p.BluRay.x264-NEW", { sizeBytes: 60 })];
    const held = await acquire(1); expect(held).toMatchObject({ grabbed: false, refusal: "authorization", reason: "upgrade budget: weekly-limit" });
    expect(fake.added).toHaveLength(3);
    releases = [release("Independent.Missing.2026.1080p.WEB-DL.x264-NEW", { sizeBytes: 1000 })];
    expect((await acquire(2)).grabbed).toBe(true); expect(fake.added).toHaveLength(4);
  });
});

describe("RSS sync minimum availability (ledger #269, owner decision 2026-10-28)", () => {
  it("FS045 opens the proven regional window and rechecks after broker authorization while preserving explicit interactive search", async () => {
    const db = dbCtx.handle.db, policyKey = "movie.searchWindow", now = nowIso();
    const policy = { daysBeforeDigitalRelease: 5, region: "BE" };
    await db.insertInto("app_settings").values({ key: policyKey, value: JSON.stringify(policy), updated_at: now }).execute();
    const digital = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
    const ids: string[] = [];
    for (const [index, title] of ["Early Window", "Changed Window"].entries()) {
      const id = await new MovieRepository(db).create({ title, year: 2026, status: "announced" }); ids.push(id);
      await db.insertInto("metadata_fields").values({ identity_id: id, field: "availability", value: JSON.stringify([{ region: "BE", type: 4, date: digital }]),
        source_provider: "tmdb", source_id: String(index + 1), fetched_at: now, confidence: 0.9, stale: 0, locked: 0, locked_at: null }).execute();
      await db.insertInto("external_aliases").values({ id: randomUUID(), identity_id: id, provider: "tmdb", namespace: "movie", value: String(index + 1),
        confidence: 0.9, verified_at: now, created_at: now }).execute();
    }
    releases = [release("Early.Window.2026.1080p.WEB-DL.x264-GRP")];
    expect((await orchestrator.rssSyncOnce(POLICY)).grabbed).toBe(1);
    const changing = new AcquisitionOrchestrator({ ...orchestratorDependencies, acquisitionCapability: async () => {
      await db.updateTable("app_settings").set({ value: JSON.stringify({ ...policy, daysBeforeDigitalRelease: 0 }) }).where("key", "=", policyKey).execute();
      return mintTestCapability("ACQUISITION", "test.dispatch", "normal");
    } });
    releases = [release("Changed.Window.2026.1080p.WEB-DL.x264-GRP")];
    expect((await changing.acquire(`movie:${ids[1]}`, POLICY, { trigger: "campaign" })).grabbed).toBe(false);
    expect(fake.added).toHaveLength(1);
    expect((await orchestrator.acquire(`movie:${ids[1]}`, POLICY, { trigger: "interactive" })).grabbed).toBe(true);
    expect(fake.added).toHaveLength(2);
  });
  it("never matches a season pack or dated episode to a same-title film", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({ title: "Fargo", year: 1996, status: "released" });
    releases = [release("Fargo.S01.1080p.WEB-DL.x264-GRP"), release("Fargo.2024.03.05.1080p.WEB-DL.x264-GRP"),
      release("Fargo.1996.1080p.WEB-DL.x264-FILM")];
    const result = await orchestrator.rssSyncOnce(POLICY);
    expect(result.grabbed).toBe(1);
    expect(fake.added.map((added) => added.title)).toEqual(["Fargo.1996.1080p.WEB-DL.x264-FILM"]);
    expect((await dbCtx.handle.db.selectFrom("grabs").select("resource_ref").execute())[0]?.resource_ref).toBe(`movie:${movieId}`);
  });
  it("keeps matching a pre-0131 legacy movie but gates a new movie with the same release dates", async () => {
    const db = dbCtx.handle.db;
    const movies = new MovieRepository(db);
    const legacy = await movies.create({ title: "Legacy Feature", year: 2026, status: "released" });
    const fresh = await movies.create({ title: "Fresh Feature", year: 2026, status: "released" });
    await db
      .updateTable("movies")
      .set({ minimum_availability: "legacy_status" })
      .where("identity_id", "=", legacy)
      .execute();
    // in cinemas now, digital release still far in the future
    for (const id of [legacy, fresh])
      await db
        .insertInto("metadata_fields")
        .values({
          identity_id: id,
          field: "availability",
          value: JSON.stringify([
            { region: "US", date: "2026-01-01", type: 3 },
            { region: "US", date: "2999-01-01", type: 4 },
          ]),
          source_provider: "tmdb",
          source_id: null,
          fetched_at: nowIso(),
          confidence: 0.9,
          locked: 0,
          locked_at: null,
          stale: 0,
        })
        .execute();
    releases = [
      release("Legacy.Feature.2026.1080p.WEBDL.x264-GRP"),
      release("Fresh.Feature.2026.1080p.WEBDL.x264-GRP"),
    ];
    await orchestrator.rssSyncOnce(POLICY);
    const refs = (await db.selectFrom("grabs").select("resource_ref").execute()).map(
      (g) => g.resource_ref
    );
    expect(refs).toEqual([`movie:${legacy}`]);
  });
});

describe("representation model (M18/R2 — simultaneous 2160p + 1080p)", () => {
  it("acquires BOTH versions independently, imports to separate roots, and never cross-recycles", async () => {
    const db = dbCtx.handle.db;
    const movies = new MovieRepository(db);
    const roots = new RootFolderRepository(db);
    const profiles = new RepresentationProfileRepository(db);

    const root4k = await roots.create({
      domain: "movie",
      path: path.join(tmp, "library", "movies-4k"),
      label: "4K",
    });
    const rootHd = await roots.create({
      domain: "movie",
      path: path.join(tmp, "library", "movies"),
      label: "HD",
    });
    const profileId = await profiles.create({
      name: "Dual 4K + 1080p",
      domain: "movie",
      isDefault: true,
      slots: [
        {
          key: "2160p",
          label: "4K",
          qualityProfileId: "qp-uhd",
          rootFolderId: root4k,
          clientTag: "uhd",
          required: true,
        },
        {
          key: "1080p",
          label: "HD",
          qualityProfileId: "qp-hd",
          rootFolderId: rootHd,
          clientTag: "hd",
          required: true,
        },
      ],
    });
    const movieId = await movies.create({ title: "Dune", year: 2021, status: "released" });
    await db
      .updateTable("movies")
      .set({ representation_profile_id: profileId })
      .where("identity_id", "=", movieId)
      .execute();

    // the feed offers both a 2160p remux and a 1080p bluray
    releases = [
      release("Dune.2021.2160p.UHD.BluRay.REMUX.HDR-GRP", { sizeBytes: 60 * 1024 ** 3 }),
      release("Dune.2021.1080p.BluRay.x264-GRP", { sizeBytes: 12 * 1024 ** 3 }),
    ];

    const { perSlot } = await orchestrator.acquireItem(`movie:${movieId}`, POLICY, {
      trigger: "auto",
    });
    const byKey = Object.fromEntries(perSlot.map((s) => [s.slot, s.result]));
    expect(byKey["2160p"]!.grabbed).toBe(true);
    expect(byKey["2160p"]!.winnerTitle).toContain("2160p");
    expect(byKey["1080p"]!.grabbed).toBe(true);
    expect(byKey["1080p"]!.winnerTitle).toContain("1080p");

    // each grab carries its representation slot + a representation-aware category
    const grabs = await db.selectFrom("grabs").selectAll().orderBy("grabbed_at").execute();
    expect(grabs).toHaveLength(2);
    const uhdGrab = grabs.find((g) => g.representation_slot === "uhd")!;
    const hdGrab = grabs.find((g) => g.representation_slot === "hd")!;
    expect(uhdGrab.release_title).toContain("2160p");
    expect(hdGrab.release_title).toContain("1080p");

    // complete + import BOTH
    await completeDownload(uhdGrab.id, { "Dune.2021.2160p.UHD.BluRay.REMUX.mkv": "u" });
    await completeDownload(hdGrab.id, { "Dune.2021.1080p.BluRay.mkv": "h" });
    const uhdImport = await orchestrator.importCompleted(uhdGrab.id);
    const hdImport = await orchestrator.importCompleted(hdGrab.id);
    expect(uhdImport.status).toBe("imported");
    expect(hdImport.status).toBe("imported");

    // files landed in SEPARATE roots
    expect(uhdImport.importedFiles[0]).toContain("movies-4k");
    expect(hdImport.importedFiles[0]!.includes("movies-4k")).toBe(false);
    // neither import recycled the other (the crux of multi-representation)
    expect(uhdImport.replacedFiles).toEqual([]);
    expect(hdImport.replacedFiles).toEqual([]);

    // both representations are filled, attached to distinct files
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const reps = await db
      .selectFrom("movie_representations")
      .selectAll()
      .where("edition_id", "=", edition.id)
      .execute();
    expect(reps.map((r) => r.slot_key).sort()).toEqual(["1080p", "2160p"]);
    expect(reps.every((r) => r.status === "filled")).toBe(true);
    const repFiles = await db.selectFrom("movie_representation_files").selectAll().execute();
    expect(repFiles).toHaveLength(2);

    // re-acquire is a no-op: both slots already filled (no downgrade false-positive)
    const again = await orchestrator.acquireItem(`movie:${movieId}`, POLICY, { trigger: "auto" });
    expect(again.perSlot.every((s) => !s.result.grabbed)).toBe(true);
    expect(again.perSlot.every((s) => s.result.reason === "no acceptable candidate")).toBe(true);
  });
});
