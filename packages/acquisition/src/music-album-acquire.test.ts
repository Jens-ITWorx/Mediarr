import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import {
  capabilityTable,
  AdapterRegistry,
  ClientRouter,
  DownloadPoller,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type IndexerQuery, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { mintTestCapability } from "@mediarr/effects/testing";
import { AcquisitionOrchestrator, type OrchestratorDeps } from "./orchestrator.js";
import type {
  MusicAlbumAcquisitionPorts,
  MusicAlbumImportRequest,
  MusicAlbumImportResult,
  MusicAlbumWantedState,
} from "./music-album.js";

/**
 * Music albums travel the SHARED indexer → decision → download client → import pipeline (Lidarr
 * parity): wanted album → music-mode search in the audio categories → music identity and quality
 * policy → grab under the client's music category → completion → the injected journaled music
 * import → import.completed / import.failed. The music library and import are injected ports.
 */
let dbCtx: TestDbContext;
let tmp: string;
let releases: RawRelease[] = [];
let queries: IndexerQuery[] = [];
let fake: FakeClientAdapter;
let deps: OrchestratorDeps;
let orchestrator: AcquisitionOrchestrator;
let poller: DownloadPoller;
let indexerId: string;
let wanted: MusicAlbumWantedState;
let importCalls: MusicAlbumImportRequest[];
let importResult: (request: MusicAlbumImportRequest) => Promise<MusicAlbumImportResult>;

const albumId = randomUUID();
const ref = `album:${albumId}`;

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
  categories: (string | undefined)[] = [];
  async testConnection() {
    return { ok: true };
  }
  async add(_cap: unknown, _c: unknown, input: { releaseTitle?: string; category?: string }) {
    this.categories.push(input.category);
    const externalId = randomUUID();
    this.jobs.set(externalId, {
      externalId, name: input.releaseTitle ?? "?", state: "downloading", progress: 0.1, sizeBytes: 1000,
      uploadedBytes: 0, ratio: 0, seedingTimeSeconds: 0, etaSeconds: null, category: null, savePath: null,
      contentPath: null, seeding: false, errorMessage: null,
    });
    return { externalId };
  }
  async getJobs(): Promise<ClientJob[]> {
    return [...this.jobs.values()];
  }
  complete(externalId: string, contentPath: string): void {
    const job = this.jobs.get(externalId)!;
    this.jobs.set(externalId, { ...job, state: "completed", progress: 1, contentPath, seeding: false });
  }
}

function release(title: string, overrides: Partial<RawRelease> = {}): RawRelease {
  return {
    protocol: "torrent", indexerId, indexerName: "FakeIdx", title, guid: randomUUID(),
    downloadUrl: `https://idx.example/dl/${encodeURIComponent(title)}.torrent`, magnetUrl: null,
    infohash: randomUUID().replace(/-/g, "").slice(0, 40), sizeBytes: 300 * 1024 ** 2,
    publishDate: new Date(Date.now() - 86_400_000).toISOString(), seeders: 40, leechers: 2,
    categories: [3000], flags: [], ...overrides,
  };
}

const POLICY: DecisionPolicy = {
  profileId: "default", allowedQualities: [], cutoff: "WEBDL-1080p", upgradesAllowed: true,
  minFormatScore: 0, cutoffFormatScore: null, formatScores: {}, sizeLimits: {}, minimumSeeders: 1,
  delay: { preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null },
  formats: [],
};

const ports: MusicAlbumAcquisitionPorts = {
  wanted: async (id) => (id === albumId ? wanted : null),
  importCompleted: async (request) => {
    importCalls.push(request);
    return importResult(request);
  },
};

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-music-acq-"));
  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
  releases = [];
  queries = [];
  importCalls = [];
  wanted = {
    albumIdentityId: albumId, status: "missing", artist: "Pink Floyd", title: "The Dark Side of the Moon",
    releaseYear: 1973, totalTracks: 10, missingTracks: 10, belowCutoffTracks: 0, minFormatTier: "lossless", reason: null,
  };
  importResult = async (request) => ({
    status: "imported", importedFiles: [path.join(tmp, "library", "music", "01.flac")], fulfilledTracks: 10, rejected: [],
    reason: request.preserveSource ? "kept" : null,
  });
  indexerId = randomUUID();
  const indexerRow: IndexersTable = {
    id: indexerId, name: "FakeIdx", protocol: "torznab", enabled: 1, priority: 0, url: "http://fake.invalid/api",
    api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null,
    query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: null, seed_time_minutes: null,
    pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso(),
  };
  await db.insertInto("indexers").values(indexerRow).execute();
  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] }, tvSearch: { available: false, params: [] },
        movieSearch: { available: false, params: [] }, musicSearch: { available: true, params: ["q", "artist", "album"] },
        bookSearch: { available: false, params: [] }, categories: [3000, 3010, 3040],
      };
    },
    async search(query) {
      queries.push(query);
      return releases;
    },
  };
  const planner = new SearchPlanner(db, () => scripted);
  fake = new FakeClientAdapter();
  const registry = new AdapterRegistry();
  registry.register(fake);
  const router = new ClientRouter(db, registry);
  await db.insertInto("download_clients").values({
    id: "client1", name: "fake-client", kind: "fake", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0,
    url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}",
    created_at: nowIso(), updated_at: nowIso(),
  }).execute();
  poller = new DownloadPoller(db, router);
  deps = {
    db,
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "test.dispatch", "normal"),
    filesystemWriteCapability: async () => mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"),
    planner, clientRouter: router, events: new EventLog(db),
    resolveDownloadOutputPath: async (_clientId, reportedPath) => ({ path: reportedPath, root: path.join(tmp, "downloads") }),
    libraryRoots: { movie: path.join(tmp, "library", "movies"), series: path.join(tmp, "library", "tv") },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    musicAlbum: ports,
  };
  orchestrator = new AcquisitionOrchestrator(deps);
  await fsp.mkdir(path.join(tmp, "downloads"), { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function complete(grabId: string): Promise<string> {
  const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
  const outDir = path.join(tmp, "downloads", grab.release_title.replace(/[^A-Za-z0-9. -]/g, "_"));
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(outDir, "01 Speak to Me.flac"), Buffer.from("audio"));
  fake.complete(grab.external_client_job_id!, outDir);
  const outcomes = await poller.pollOnce();
  expect(outcomes.find((o) => o.grabId === grabId)!.transition).toBe("completed");
  return outDir;
}

const events = (type: string) =>
  dbCtx.handle.db.selectFrom("events").select(["type", "payload", "resource_ref"]).where("type", "=", type).execute();

describe("music album acquisition through indexers", () => {
  it("searches music mode in the audio categories, picks the lossless album and files it under music", async () => {
    releases = [
      release("Pink Floyd - The Dark Side of the Moon (1973) [MP3 320]", { seeders: 500 }),
      release("Pink Floyd - Wish You Were Here (1975) [FLAC]"),
      release("Pink Floyd - The Dark Side of the Moon (1973) [FLAC]"),
    ];
    const { perSlot } = await orchestrator.acquireItem(ref, POLICY, { trigger: "auto" });
    expect(perSlot).toHaveLength(1);
    expect(perSlot[0]!.result).toMatchObject({ grabbed: true, winnerTitle: "Pink Floyd - The Dark Side of the Moon (1973) [FLAC]" });
    expect(queries[0]).toMatchObject({ mode: "music", q: "Pink Floyd The Dark Side of the Moon", categories: [3000, 3010, 3040] });
    expect(fake.categories).toEqual(["mediarr-music"]);
    const snapshot = await dbCtx.handle.db.selectFrom("decision_snapshots").select("candidates").where("resource_ref", "=", ref).executeTakeFirstOrThrow();
    const candidates = JSON.parse(snapshot.candidates) as { title: string; rejections: string[] }[];
    expect(candidates.find((c) => c.title.includes("MP3"))!.rejections).toContain("Release is lossy; the music quality policy requires lossless");
    expect(candidates.find((c) => c.title.includes("Wish You"))!.rejections).toContain('album "The Dark Side of the Moon" is not in the release title');
  });

  it("imports the completed download through the music import and emits import.completed", async () => {
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    const { perSlot } = await orchestrator.acquireItem(ref, POLICY);
    const grabId = perSlot[0]!.result.grabId!;
    const outDir = await complete(grabId);
    const result = await orchestrator.importCompleted(grabId, { jobId: "job-1" });
    expect(result).toMatchObject({ status: "imported", importedFiles: [path.join(tmp, "library", "music", "01.flac")] });
    expect(importCalls).toHaveLength(1);
    expect(importCalls[0]).toMatchObject({
      grabId, albumIdentityId: albumId, resourceRef: ref, outputPath: outDir, sourceRoot: path.join(tmp, "downloads"),
      // a completed torrent keeps seeding, so the music import copies or links instead of moving
      preserveSource: true, jobId: "job-1", importPolicy: deps.importPolicy,
    });
    const grab = await dbCtx.handle.db.selectFrom("grabs").select("status").where("id", "=", grabId).executeTakeFirstOrThrow();
    expect(grab.status).toBe("imported");
    const completed = await events("import.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]!.resource_ref).toBe(ref);
    expect(JSON.parse(completed[0]!.payload)).toMatchObject({ grabId, fulfilledTracks: 10, partial: false });
    // an already imported grab is not imported twice
    expect((await orchestrator.importCompleted(grabId)).reason).toBe("already imported");
    expect(importCalls).toHaveLength(1);
  });

  it("a partial import still completes the grab and reports the album as partial", async () => {
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    importResult = async () => ({
      status: "partial", importedFiles: ["/lib/01.flac"], fulfilledTracks: 1,
      rejected: [{ file: "02.flac", reason: "no matching wanted track" }], reason: null,
    });
    const grabId = (await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result.grabId!;
    await complete(grabId);
    const result = await orchestrator.importCompleted(grabId);
    expect(result.status).toBe("imported");
    expect(result.reason).toBe("some album tracks were not imported");
    expect(JSON.parse((await events("import.completed"))[0]!.payload)).toMatchObject({ partial: true, rejectedFiles: 1 });
  });

  it("a failed import blocklists the release, emits import.failed and the next search picks another", async () => {
    releases = [
      release("Pink Floyd - The Dark Side of the Moon [FLAC 24bit]"),
      release("Pink Floyd - The Dark Side of the Moon [FLAC]"),
    ];
    importResult = async () => ({
      status: "failed", importedFiles: [], fulfilledTracks: 0,
      rejected: [{ file: "x.flac", reason: "actual audio streams are not proven lossless" }], reason: null,
    });
    const first = (await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result;
    expect(first.winnerTitle).toBe("Pink Floyd - The Dark Side of the Moon [FLAC 24bit]");
    await complete(first.grabId!);
    const failed = await orchestrator.importCompleted(first.grabId!);
    expect(failed).toMatchObject({ status: "failed", reason: "actual audio streams are not proven lossless" });
    const grab = await dbCtx.handle.db.selectFrom("grabs").select(["status", "failure_reason"]).where("id", "=", first.grabId!).executeTakeFirstOrThrow();
    expect(grab).toEqual({ status: "failed", failure_reason: "import_failure: actual audio streams are not proven lossless" });
    expect(await events("import.failed")).toHaveLength(1);
    const second = (await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result;
    expect(second).toMatchObject({ grabbed: true, winnerTitle: "Pink Floyd - The Dark Side of the Moon [FLAC]" });
  });

  it("a storage problem keeps the download for a retry instead of blocklisting the release", async () => {
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    importResult = async () => ({
      status: "failed", importedFiles: [], fulfilledTracks: 0,
      rejected: [{ file: "x.flac", reason: "EACCES: permission denied, mkdir '/media/music/Pink Floyd'" }], reason: null,
    });
    const grabId = (await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result.grabId!;
    await complete(grabId);
    expect(await orchestrator.importCompleted(grabId)).toMatchObject({ status: "failed", retryable: true });
    const grab = await dbCtx.handle.db.selectFrom("grabs").select("status").where("id", "=", grabId).executeTakeFirstOrThrow();
    expect(grab.status).toBe("completed");
    expect(await events("import.failed")).toHaveLength(0);
  });

  it("review work keeps the release eligible and the grab completed", async () => {
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    importResult = async () => ({ status: "needs_review", importedFiles: [], fulfilledTracks: 0, rejected: [], reason: "Music import is pending" });
    const grabId = (await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result.grabId!;
    await complete(grabId);
    expect(await orchestrator.importCompleted(grabId)).toMatchObject({ status: "needs_review", reason: "Music import is pending" });
    expect((await dbCtx.handle.db.selectFrom("grabs").select("status").where("id", "=", grabId).executeTakeFirstOrThrow()).status).toBe("completed");
    expect(await events("import.failed")).toEqual([]);
  });

  it("an unsafe payload fails closed before the music import runs", async () => {
    const screened = new AcquisitionOrchestrator({
      ...deps,
      screenPayload: async ({ files }) => ({ failClosed: files.some((f) => f.endsWith(".flac")), reason: "synthetic denial" }),
    });
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    const grabId = (await screened.acquireItem(ref, POLICY)).perSlot[0]!.result.grabId!;
    await complete(grabId);
    expect(await screened.importCompleted(grabId)).toMatchObject({ status: "failed", reason: "unsafe_payload: synthetic denial" });
    expect(importCalls).toEqual([]);
  });
});

describe("music album admission", () => {
  it.each(["complete", "cutoff_unmet", "unmonitored", "unreleased", "unavailable"] as const)(
    "refuses a %s album before any indexer is searched",
    async (status) => {
      wanted = { ...wanted, status, missingTracks: 0 };
      releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
      const result = (await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result;
      expect(result.grabbed).toBe(false);
      expect(result.reason).toMatch(status === "cutoff_unmet" ? /review the upgrade/ : new RegExp(status));
      expect(queries).toEqual([]);
      // direct acquire (delay resume, RSS) is gated by target resolution as well
      expect((await orchestrator.acquire(ref, POLICY)).reason).toBe("unknown resource");
      expect(fake.jobs.size).toBe(0);
    }
  );

  it("refuses when the server did not compose the music album ports", async () => {
    const bareDeps: OrchestratorDeps = { ...deps };
    delete bareDeps.musicAlbum;
    const bare = new AcquisitionOrchestrator(bareDeps);
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    expect((await bare.acquireItem(ref, POLICY)).perSlot[0]!.result.reason).toBe("Music album acquisition is not configured");
    expect(queries).toEqual([]);
  });

  it("Observe/Paused: a denied acquisition capability never reaches the download client", async () => {
    const observed = new AcquisitionOrchestrator({ ...deps, acquisitionPreflight: async () => false, acquisitionCapability: async () => null });
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    expect((await observed.acquireItem(ref, POLICY)).perSlot[0]!.result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
    expect(await dbCtx.handle.db.selectFrom("grabs").select(["status", "failure_reason"]).execute()).toEqual([
      { status: "abandoned", failure_reason: "dispatch_suppressed_by_mode" },
    ]);
  });

  it("an album completed while the search ran is not dispatched", async () => {
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    const original = ports.wanted;
    let calls = 0;
    const racing = new AcquisitionOrchestrator({
      ...deps,
      musicAlbum: { ...ports, wanted: async (id) => (++calls > 2 ? { ...wanted, status: "complete" } : original(id)) },
    });
    expect((await racing.acquireItem(ref, POLICY)).perSlot[0]!.result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
  });

  it("a live album grab holds a second search", async () => {
    releases = [release("Pink Floyd - The Dark Side of the Moon [FLAC]")];
    expect((await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result.grabbed).toBe(true);
    releases = [release("Pink Floyd - The Dark Side of the Moon (Remaster) [FLAC]")];
    expect((await orchestrator.acquireItem(ref, POLICY)).perSlot[0]!.result.reason).toBe("already downloading this item and representation");
    expect(fake.jobs.size).toBe(1);
  });
});
