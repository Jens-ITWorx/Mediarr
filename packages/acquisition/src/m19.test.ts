import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { MovieRepository, RepresentationProfileRepository, RootFolderRepository } from "@mediarr/domain";
import { capabilityTable,
  AdapterRegistry,
  ClientRouter,
  DownloadPoller,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { NamingEngine } from "@mediarr/naming";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { AcquisitionOrchestrator } from "./orchestrator.js";
import { mintTestCapability } from "@mediarr/effects/testing";

/**
 * M19 acceptance — representation-aware naming + media-server multi-version layouts.
 * split (per-root) and merged (one folder, media-server "versions") placements; editorial
 * edition vs technical representation orthogonality; no collisions; no representation loss.
 */

let dbCtx: TestDbContext;
let tmp: string;
let releases: RawRelease[] = [];
let fake: FakeAdapter;
let orchestrator: AcquisitionOrchestrator;
let poller: DownloadPoller;
let indexerId: string;

class FakeAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", { supportsPause: true, supportsRemove: true, reportsOutputPath: true, supportsSeedingState: true, supportsAddPaused: true });
  jobs = new Map<string, ClientJob>();
  async testConnection() {
    return { ok: true };
  }
  async add(_cap: unknown, _c: unknown, input: { releaseTitle?: string }) {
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
  complete(id: string, contentPath: string): void {
    const j = this.jobs.get(id)!;
    this.jobs.set(id, { ...j, state: "completed", progress: 1, contentPath, seeding: true });
  }
}

function release(title: string, overrides: Partial<RawRelease> = {}): RawRelease {
  return {
    indexerId, indexerName: "Idx", title, guid: randomUUID(),
    downloadUrl: `https://idx.example/${encodeURIComponent(title)}.torrent`, magnetUrl: null,
    infohash: randomUUID().replace(/-/g, "").slice(0, 40), sizeBytes: 4 * 1024 ** 3,
    publishDate: new Date(Date.now() - 86_400_000).toISOString(), seeders: 100, leechers: 3,
    categories: [2000], flags: [], protocol: "torrent", ...overrides,
  };
}

const POLICY: DecisionPolicy = {
  profileId: "p1",
  allowedQualities: ["WEBDL-1080p", "Bluray-1080p", "Remux-1080p", "WEBDL-2160p", "Bluray-2160p", "Remux-2160p"],
  cutoff: "WEBDL-1080p", upgradesAllowed: true, minFormatScore: 0, cutoffFormatScore: null,
  formatScores: {}, sizeLimits: {}, minimumSeeders: 1,
  delay: { preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null },
  formats: [],
};

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-m19-"));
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
  indexerId = randomUUID();
  const ix: IndexersTable = {
    id: indexerId, name: "Idx", protocol: "torznab", enabled: 1, priority: 0, url: "http://x/api",
    api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null,
    rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null,
    seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null,
    created_at: nowIso(), updated_at: nowIso(),
  };
  await db.insertInto("indexers").values(ix).execute();
  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] }, tvSearch: { available: false, params: [] },
        movieSearch: { available: true, params: ["q"] }, musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] }, categories: [2000],
      };
    },
    async search() {
      return releases;
    },
  };
  const planner = new SearchPlanner(db, () => scripted);
  fake = new FakeAdapter();
  const registry = new AdapterRegistry();
  registry.register(fake);
  const router = new ClientRouter(db, registry);
  await db.insertInto("download_clients").values({
    id: "c1", name: "fake", kind: "fake", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0,
    url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}",
    created_at: nowIso(), updated_at: nowIso(),
  }).execute();
  poller = new DownloadPoller(db, router);
  orchestrator = new AcquisitionOrchestrator({
    db,
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "test.dispatch", "normal"),
    filesystemWriteCapability: async () => mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"), planner, clientRouter: router, events: new EventLog(db),
    resolveDownloadOutputPath: async (_clientId, reportedPath) => ({ path: reportedPath, root: path.join(tmp, "downloads") }),
    libraryRoots: { movie: path.join(tmp, "library", "movies"), series: path.join(tmp, "library", "tv") },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
    loadPolicyForProfile: async (id) => {
      if (id === "qp-uhd") return { ...POLICY, allowedQualities: ["WEBDL-2160p", "Bluray-2160p", "Remux-2160p"], cutoff: "Bluray-2160p" };
      if (id === "qp-hd") return { ...POLICY, allowedQualities: ["WEBDL-1080p", "Bluray-1080p"], cutoff: "Bluray-1080p" };
      return POLICY;
    },
  });
  await fsp.mkdir(path.join(tmp, "downloads"), { recursive: true });
});

afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function completeDownload(grabId: string, fileName: string): Promise<void> {
  const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
  const outDir = path.join(tmp, "downloads", grab.release_title.slice(0, 60).replace(/[^A-Za-z0-9. -]/g, "_"));
  await fsp.mkdir(outDir, { recursive: true });
  const file = path.join(outDir, fileName);
  await fsp.writeFile(file, "x".repeat(2000));
  fake.complete(grab.external_client_job_id!, file);
  await poller.pollOnce();
}

async function dualMovie(): Promise<string> {
  const db = dbCtx.handle.db;
  const roots = new RootFolderRepository(db);
  const profiles = new RepresentationProfileRepository(db);
  const root4k = await roots.create({ domain: "movie", path: path.join(tmp, "library", "movies-4k"), label: "4K" });
  const rootHd = await roots.create({ domain: "movie", path: path.join(tmp, "library", "movies"), label: "HD" });
  const profileId = await profiles.create({
    name: "Dual", domain: "movie", isDefault: true,
    slots: [
      { key: "2160p", label: "2160p", qualityProfileId: "qp-uhd", rootFolderId: root4k, clientTag: "uhd", required: true },
      { key: "1080p", label: "1080p", qualityProfileId: "qp-hd", rootFolderId: rootHd, clientTag: "hd", required: true },
    ],
  });
  const movieId = await new MovieRepository(db).create({ title: "Dune", year: 2021, status: "released" });
  await db.updateTable("movies").set({ representation_profile_id: profileId }).where("identity_id", "=", movieId).execute();
  releases = [
    release("Dune.2021.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 60 * 1024 ** 3 }),
    release("Dune.2021.1080p.BluRay.x264-GRP", { sizeBytes: 12 * 1024 ** 3 }),
  ];
  return movieId;
}

describe("M19 representation naming + placement", () => {
  it("keeps durable representation identity when RSS encounters post-processing holds", async () => {
    const db = dbCtx.handle.db;
    const movieId = await dualMovie();
    await orchestrator.acquireItem(`movie:${movieId}`, POLICY);
    for (const grab of await db.selectFrom("grabs").selectAll().execute()) {
      await completeDownload(grab.id, `${grab.release_title}.mkv`);
      await orchestrator.importCompleted(grab.id);
    }
    await db.updateTable("file_assets").set({ post_processing_until: new Date(Date.now() + 3600_000).toISOString() }).execute();
    releases = [release("Dune.2021.1080p.BluRay.x265-NEW"), release("Dune.2021.2160p.BluRay.x265-NEW")];
    await orchestrator.rssSyncOnce(POLICY, { feedCatchup: true });
    const delays = await db.selectFrom("acquisition_delays").selectAll().execute();
    expect(delays).toHaveLength(2);
    expect(delays.every(row => row.slot_id && row.reason === "post-processing hold")).toBe(true);
    expect(delays.map(row => row.slot_key).sort()).toEqual(["1080p", "2160p"]);
  });
  it("durably resumes a delayed RSS target after the feed forgets it, using fresh candidates", async () => {
    const db = dbCtx.handle.db;
    const movieId = await new MovieRepository(db).create({
      title: "Dune",
      year: 2021,
      status: "released",
    });
    releases = [
      release("Dune.2021.1080p.BluRay.x264-GRP", { publishDate: new Date().toISOString() }),
    ];
    const delayed = { ...POLICY, delay: { ...POLICY.delay, torrentDelayMinutes: 60 } };
    expect((await orchestrator.rssSyncOnce(delayed, { feedCatchup: true })).grabbed).toBe(0);
    expect(await db.selectFrom("acquisition_delays").selectAll().execute()).toHaveLength(1);
    expect((await orchestrator.rssSyncOnce(delayed, { feedCatchup: true })).checked).toBe(0);
    releases = [release("Dune.2021.1080p.BluRay.x265-FRESH")];
    const { AcquisitionDelays } = await import("./delays.js");
    await db
      .updateTable("acquisition_delays")
      .set({ next_at: "2020-01-01T00:00:00.000Z" })
      .execute();
    await new AcquisitionDelays(db).sweep(async (row) => {
      const result = await orchestrator.acquire(row.resource_ref, POLICY, { persistDelay: false });
      expect(result.winnerTitle).toContain("FRESH");
      return { state: "completed", reason: "fresh acquired" };
    });
    expect(fake.jobs.size).toBe(1);
    expect(
      (await db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow()).resource_ref
    ).toBe(`movie:${movieId}`);
  });

  it("persists interactive/search delay without a grab and returns its exact deadline", async () => {
    const db = dbCtx.handle.db;
    const movieId = await new MovieRepository(db).create({
      title: "Dune",
      year: 2021,
      status: "released",
    });
    const published = new Date().toISOString();
    releases = [release("Dune.2021.1080p.BluRay.x264-GRP", { publishDate: published })];
    const result = await orchestrator.acquire(`movie:${movieId}`, {
      ...POLICY,
      delay: { ...POLICY.delay, torrentDelayMinutes: 60 },
    });
    expect(result.pendingUntil).toBe(new Date(Date.parse(published) + 3600_000).toISOString());
    expect(fake.jobs.size).toBe(0);
    expect(await db.selectFrom("acquisition_delays").selectAll().execute()).toHaveLength(1);
  });
  it("SPLIT: two representations of one edition land in separate roots; no loss", async () => {
    const db = dbCtx.handle.db;
    const movieId = await dualMovie();
    await orchestrator.acquireItem(`movie:${movieId}`, POLICY, { trigger: "auto" });
    const grabs = await db.selectFrom("grabs").selectAll().execute();
    for (const g of grabs) {
      await completeDownload(g.id, `${g.release_title}.mkv`);
      await orchestrator.importCompleted(g.id);
    }
    const files = (await db.selectFrom("file_assets").select("path").execute()).map((f) => f.path.replace(/\\/g, "/"));
    expect(files).toHaveLength(2);
    expect(files.some((f) => f.includes("movies-4k"))).toBe(true);
    expect(files.some((f) => !f.includes("movies-4k"))).toBe(true);
    const reps = await db.selectFrom("movie_representations").selectAll().execute();
    expect(reps.filter((r) => r.status === "filled")).toHaveLength(2);
  });

  it("MERGED: both representations share ONE folder with representation-labeled filenames", async () => {
    const db = dbCtx.handle.db;
    await db.insertInto("app_settings").values({ key: "representation.placement", value: "merged", updated_at: nowIso() }).execute();
    const movieId = await dualMovie();
    await orchestrator.acquireItem(`movie:${movieId}`, POLICY, { trigger: "auto" });
    const grabs = await db.selectFrom("grabs").selectAll().execute();
    for (const g of grabs) {
      await completeDownload(g.id, `${g.release_title}.mkv`);
      const r = await orchestrator.importCompleted(g.id);
      expect(r.status).toBe("imported");
    }
    const files = (await db.selectFrom("file_assets").select("path").execute()).map((f) => f.path.replace(/\\/g, "/"));
    expect(files).toHaveLength(2);
    const dirs = new Set(files.map((f) => f.slice(0, f.lastIndexOf("/"))));
    expect(dirs.size).toBe(1); // ONE shared folder -> media server groups as versions
    expect(files.some((f) => f.includes("2160p"))).toBe(true);
    expect(files.some((f) => f.includes("1080p"))).toBe(true);
    expect(new Set(files).size).toBe(2); // distinct, no collision
    const events = await db.selectFrom("events").select(["type", "payload"]).where("type", "=", "representation.published").execute();
    expect(events).toHaveLength(2);
    expect(events.every((e) => JSON.parse(e.payload as string).placement === "merged")).toBe(true);
  });

  it("naming: editorial edition and technical representation stay orthogonal", () => {
    const engine = new NamingEngine();
    const uhd = engine.movie({ title: "Blade Runner", year: 1982, edition: "Director's Cut", representation: "2160p", merged: true, quality: "Remux-2160p", releaseGroup: "GRP", extension: ".mkv" });
    const hd = engine.movie({ title: "Blade Runner", year: 1982, edition: "Director's Cut", representation: "1080p", merged: true, quality: "Bluray-1080p", releaseGroup: "GRP", extension: ".mkv" });
    expect(uhd.fileName).toContain("2160p");
    expect(hd.fileName).toContain("1080p");
    expect(uhd.fileName).not.toBe(hd.fileName); // representation differentiates within one edition
  });
});
