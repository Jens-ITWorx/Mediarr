import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import {
  setSeriesSlotMonitoring,
  MovieRepository,
  MovieRepresentationRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  EpisodeRepresentationRepository,
  FileAssetRepository,
  beginVideoRootOverride,
  settleVideoRootOverride,
} from "@mediarr/domain";
import {
  capabilityTable,
  AdapterRegistry,
  ClientRouter,
  DownloadPoller,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { Observatory, SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin, statIdentity } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import { AcquisitionOrchestrator } from "./orchestrator.js";
import { mintTestCapability } from "@mediarr/effects/testing";

/**
 * V4-C3 — durable canonical representation identity, adversarial.
 *
 * The failure the fourth review flagged: a grab stored only `clientTag ?? key` and import re-resolved
 * it against the CURRENT profile. Editing the profile's clientTag (or renaming a slot key) between
 * dispatch and import broke the mapping, so a UHD import could miss its slot and fall back to
 * edition-level placement — recycling the HD file.
 *
 * Each test dispatches the UHD representation, then MUTATES the profile (clientTag AND slot-key rename)
 * before the download completes, then RESTARTS the orchestrator (fresh instance, nothing cached) and
 * imports. The original canonical slot must be fulfilled off the grab's durable identity, HD must be
 * untouched, and an unresolvable durable slot must FAIL CLOSED (never edition-level fallback).
 */

let dbCtx: TestDbContext;
let tmp: string;
let releases: RawRelease[] = [];
let fake: FakeAdapter;
let poller: DownloadPoller;
let indexerId: string;
let router: ClientRouter;

class FakeAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", {
    supportsPause: true,
    supportsRemove: true,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
  });
  jobs = new Map<string, ClientJob>();
  async testConnection() {
    return { ok: true };
  }
  async add(_cap: unknown, _c: unknown, input: { releaseTitle?: string }) {
    const externalId = randomUUID();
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
      savePath: null,
      contentPath: null,
      seeding: false,
      errorMessage: null,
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
    indexerId,
    indexerName: "Idx",
    title,
    guid: randomUUID(),
    downloadUrl: `https://idx.example/${encodeURIComponent(title)}.torrent`,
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
    "WEBDL-1080p",
    "Bluray-1080p",
    "Remux-1080p",
    "WEBDL-2160p",
    "Bluray-2160p",
    "Remux-2160p",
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

/** A fresh orchestrator over the SAME db/router/planner — models a process restart (nothing cached). */
function makeOrchestrator(
  overrides: Partial<ConstructorParameters<typeof AcquisitionOrchestrator>[0]> = {}
): AcquisitionOrchestrator {
  const db = dbCtx.handle.db;
  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        tvSearch: { available: true, params: ["q"] },
        movieSearch: { available: true, params: ["q"] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] },
        categories: [2000],
      };
    },
    async search() {
      return releases;
    },
  };
  const planner = new SearchPlanner(db, () => scripted);
  return new AcquisitionOrchestrator({
    db,
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "test.dispatch", "normal"),
    filesystemWriteCapability: async () =>
      mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"),
    planner,
    clientRouter: router,
    events: new EventLog(db),
    resolveDownloadOutputPath: async (_clientId, reportedPath) => ({
      path: reportedPath,
      root: path.join(tmp, "downloads"),
    }),
    libraryRoots: {
      movie: path.join(tmp, "library", "movies"),
      series: path.join(tmp, "library", "tv"),
    },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
    loadPolicyForProfile: async (id) => {
      if (id === "a1325981-16f6-4977-bb91-8f3e1d531eee")
        return {
          ...POLICY,
          profileId: id,
          allowedQualities: ["WEBDL-2160p", "Bluray-2160p", "Remux-2160p"],
          cutoff: "Bluray-2160p",
        };
      if (id === "dd06d332-2fc6-4882-beb7-691c71a6b59e")
        return {
          ...POLICY,
          profileId: id,
          allowedQualities: ["WEBDL-1080p", "Bluray-1080p"],
          cutoff: "Bluray-1080p",
        };
      return POLICY;
    },
    ...overrides,
  });
}

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-c3-"));
  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  indexerId = randomUUID();
  for (const [id, name, items] of [
    ["a1325981-16f6-4977-bb91-8f3e1d531eee", "UHD", ["WEBDL-2160p", "Bluray-2160p", "Remux-2160p"]],
    ["dd06d332-2fc6-4882-beb7-691c71a6b59e", "HD", ["WEBDL-1080p", "Bluray-1080p"]],
  ] as const)
    await db
      .insertInto("quality_profiles")
      .values({
        id,
        name,
        items: JSON.stringify(items),
        cutoff: items[0],
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
  const ix: IndexersTable = {
    id: indexerId,
    name: "Idx",
    protocol: "torznab",
    enabled: 1,
    priority: 0,
    url: "http://x/api",
    api_key: null,
    categories: "[]",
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
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  await db.insertInto("indexers").values(ix).execute();
  fake = new FakeAdapter();
  const registry = new AdapterRegistry();
  registry.register(fake);
  router = new ClientRouter(db, registry);
  await db
    .insertInto("download_clients")
    .values({
      id: "c1",
      name: "fake",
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
  await fsp.mkdir(path.join(tmp, "downloads"), { recursive: true });
});

afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function completeDownload(grabId: string, fileName: string): Promise<void> {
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
  const file = path.join(outDir, fileName);
  await fsp.writeFile(file, "x".repeat(2000));
  fake.complete(grab.external_client_job_id!, file);
  await poller.pollOnce();
}

/** Rename the profile's UHD slot clientTag AND key — the exact edit the old tag-resolver could not survive. */
async function sabotageUhdSlot(domain: "movie" | "series"): Promise<void> {
  const profiles = new RepresentationProfileRepository(dbCtx.handle.db);
  const [profile] = await profiles.list(domain);
  const slots = profile!.slots.map((s) =>
    s.key === "2160p" ? { ...s, key: "uhd-renamed", clientTag: "ultra-changed" } : s
  );
  await profiles.update(profile!.id, { slots });
}

async function dualMovie(): Promise<string> {
  const db = dbCtx.handle.db;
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
    name: "Dual",
    domain: "movie",
    isDefault: true,
    slots: [
      {
        key: "2160p",
        label: "2160p",
        qualityProfileId: "a1325981-16f6-4977-bb91-8f3e1d531eee",
        rootFolderId: root4k,
        clientTag: "uhd",
        required: true,
      },
      {
        key: "1080p",
        label: "1080p",
        qualityProfileId: "dd06d332-2fc6-4882-beb7-691c71a6b59e",
        rootFolderId: rootHd,
        clientTag: "hd",
        required: true,
      },
    ],
  });
  const movieId = await new MovieRepository(db).create({
    title: "Dune",
    year: 2021,
    status: "released",
  });
  await db
    .updateTable("movies")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", movieId)
    .execute();
  releases = [
    release("Dune.2021.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 60 * 1024 ** 3 }),
    release("Dune.2021.1080p.BluRay.x264-GRP", { sizeBytes: 12 * 1024 ** 3 }),
  ];
  return movieId;
}

async function dualEpisode(): Promise<{ episodeId: string }> {
  const db = dbCtx.handle.db;
  const roots = new RootFolderRepository(db);
  const profiles = new RepresentationProfileRepository(db);
  const root4k = await roots.create({
    domain: "series",
    path: path.join(tmp, "library", "tv-4k"),
    label: "4K",
  });
  const rootHd = await roots.create({
    domain: "series",
    path: path.join(tmp, "library", "tv"),
    label: "HD",
  });
  const profileId = await profiles.create({
    name: "Dual",
    domain: "series",
    isDefault: true,
    slots: [
      {
        key: "2160p",
        label: "2160p",
        qualityProfileId: "a1325981-16f6-4977-bb91-8f3e1d531eee",
        rootFolderId: root4k,
        clientTag: "uhd",
        required: true,
      },
      {
        key: "1080p",
        label: "1080p",
        qualityProfileId: "dd06d332-2fc6-4882-beb7-691c71a6b59e",
        rootFolderId: rootHd,
        clientTag: "hd",
        required: true,
      },
    ],
  });
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Severance", year: 2022 });
  await series.addSeason(seriesId, 1);
  const episodeId = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "Good News",
  });
  await db
    .updateTable("series")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", seriesId)
    .execute();
  // both personas monitor their slot so both grabs are dispatched
  const reps = new EpisodeRepresentationRepository(db);
  await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "2160p",
    monitored: true,
    rootFolderId: root4k,
    qualityProfileId: "a1325981-16f6-4977-bb91-8f3e1d531eee",
  });
  await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "1080p",
    monitored: true,
    rootFolderId: rootHd,
    qualityProfileId: "dd06d332-2fc6-4882-beb7-691c71a6b59e",
  });
  releases = [
    release("Severance.S01E01.2160p.WEB-DL.x265-GRP", { sizeBytes: 8 * 1024 ** 3 }),
    release("Severance.S01E01.1080p.WEB-DL.x264-GRP", { sizeBytes: 3 * 1024 ** 3 }),
  ];
  return { episodeId };
}

describe("current setup compatibility at acquisition", () => {
  it("RSS retains valid releases and its quota reservation when completion telemetry fails", async () => {
    await dualMovie();
    releases = [release("Dune.2021.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 60 * 1024 ** 3 })];
    const completion = vi.spyOn(Observatory.prototype, "completeReservation").mockRejectedValueOnce(new Error("synthetic local telemetry failure"));
    try {
      const report = await makeOrchestrator().rssSyncOnce(POLICY);
      expect(report.grabbed).toBe(1);
      expect(fake.jobs.size).toBe(1);
      expect(await dbCtx.handle.db.selectFrom("indexer_events").select(["kind", "error"]).where("indexer_id", "=", indexerId)
        .where("kind", "in", ["search", "search_reserved"]).execute()).toEqual([{ kind: "search_reserved", error: null }]);
    } finally { completion.mockRestore(); }
  });
  it.each(["series", "season", "episode"] as const)(
    "rejects native %s OFF/ON ABA without any persona wish or fallback change",
    async (boundary) => {
      const db = dbCtx.handle.db,
        { episodeId } = await dualEpisode();
      const row = await db
        .selectFrom("episodes")
        .select("series_identity_id")
        .where("identity_id", "=", episodeId)
        .executeTakeFirstOrThrow();
      expect(await db.selectFrom("series_slot_monitor_intents").selectAll().execute()).toEqual([]);
      const orchestrator = makeOrchestrator(),
        ref = `episode:${episodeId}`;
      const before = await orchestrator.resolveCurrentDecisionContext(ref, POLICY, {
        representationSlotKey: "1080p",
      });
      const repo = new SeriesRepository(db);
      if (boundary === "series") {
        await repo.setSeriesMonitored(row.series_identity_id, false);
        await repo.setSeriesMonitored(row.series_identity_id, true);
      }
      if (boundary === "season") {
        await repo.setSeasonMonitored(row.series_identity_id, 1, false);
        await repo.setSeasonMonitored(row.series_identity_id, 1, true);
      }
      if (boundary === "episode") {
        await repo.setEpisodeMonitored(episodeId, false);
        await repo.setEpisodeMonitored(episodeId, true);
      }
      await expect(orchestrator.validateCurrentDecisionSlot(ref, before)).rejects.toThrow(
        "changed"
      );
      expect(await db.selectFrom("series_slot_monitor_intents").selectAll().execute()).toEqual([]);
      expect(
        (
          await db
            .selectFrom("series_native_monitor_revisions")
            .select("revision")
            .where("series_identity_id", "=", row.series_identity_id)
            .executeTakeFirstOrThrow()
        ).revision
      ).toBe(2);
    }
  );
  it("RSS honors a future Series slot wish and rejects same-state monitoring ABA", async () => {
    const db = dbCtx.handle.db,
      { episodeId } = await dualEpisode();
    const episode = await db
      .selectFrom("episodes")
      .select("series_identity_id")
      .where("identity_id", "=", episodeId)
      .executeTakeFirstOrThrow();
    const profiles = new RepresentationProfileRepository(db),
      profile = (await profiles.list("series"))[0]!;
    await profiles.update(profile.id, {
      slots: profile.slots.map((slot) => ({ ...slot, required: false })),
    });
    await db
      .deleteFrom("episode_representations")
      .where("episode_identity_id", "=", episodeId)
      .execute();
    await setSeriesSlotMonitoring(db, episode.series_identity_id, "1080p", true, 0);
    releases = [release("Severance.S01E01.1080p.WEB-DL.x264-GRP", { sizeBytes: 3 * 1024 ** 3 })];
    const orchestrator = makeOrchestrator();
    const context = await orchestrator.resolveCurrentDecisionContext(
      `episode:${episodeId}`,
      POLICY,
      { representationSlotKey: "1080p" }
    );
    await setSeriesSlotMonitoring(db, episode.series_identity_id, "1080p", false, 1);
    expect((await orchestrator.rssSyncOnce(POLICY)).grabbed).toBe(0);
    await setSeriesSlotMonitoring(db, episode.series_identity_id, "1080p", true, 2);
    await expect(
      orchestrator.validateCurrentDecisionSlot(`episode:${episodeId}`, context)
    ).rejects.toThrow("changed");
    await setSeriesSlotMonitoring(db, episode.series_identity_id, "1080p", true, 3, [
      { seasonNumber: 1, monitored: true },
      { seasonNumber: 2, monitored: false },
    ]);
    const seasonContext = await orchestrator.resolveCurrentDecisionContext(
      `episode:${episodeId}`,
      POLICY,
      { representationSlotKey: "1080p" }
    );
    await setSeriesSlotMonitoring(db, episode.series_identity_id, "1080p", true, 4, [
      { seasonNumber: 1, monitored: false },
    ]);
    expect((await orchestrator.rssSyncOnce(POLICY)).grabbed).toBe(0);
    await setSeriesSlotMonitoring(db, episode.series_identity_id, "1080p", true, 5, [
      { seasonNumber: 1, monitored: true },
    ]);
    await expect(
      orchestrator.validateCurrentDecisionSlot(`episode:${episodeId}`, seasonContext)
    ).rejects.toThrow("changed");
    const repo = new SeriesRepository(db);
    for (const boundary of ["season", "episode", "series"] as const) {
      const before = await orchestrator.resolveCurrentDecisionContext(
        `episode:${episodeId}`,
        POLICY,
        { representationSlotKey: "1080p" }
      );
      if (boundary === "season")
        await repo.setSeasonMonitored(episode.series_identity_id, 1, false);
      if (boundary === "episode") await repo.setEpisodeMonitored(episodeId, false);
      if (boundary === "series") await repo.setSeriesMonitored(episode.series_identity_id, false);
      expect((await orchestrator.rssSyncOnce(POLICY)).grabbed, boundary).toBe(0);
      if (boundary === "season") await repo.setSeasonMonitored(episode.series_identity_id, 1, true);
      if (boundary === "episode") await repo.setEpisodeMonitored(episodeId, true);
      if (boundary === "series") await repo.setSeriesMonitored(episode.series_identity_id, true);
      await expect(
        orchestrator.validateCurrentDecisionSlot(`episode:${episodeId}`, before)
      ).rejects.toThrow("changed");
    }
    expect((await orchestrator.rssSyncOnce(POLICY)).grabbed).toBe(1);
    const grab = await db
      .selectFrom("grabs")
      .select(["representation_slot_key", "representation_slot_id"])
      .executeTakeFirstOrThrow();
    expect(grab.representation_slot_key).toBe("1080p");
    expect(grab.representation_slot_id).not.toBeNull();
  });
  it("keeps RSS held during an item root move and dispatches to the effective slot afterwards", async () => {
    const db = dbCtx.handle.db,
      movieId = await dualMovie(),
      custom = path.join(tmp, "library", "movies", "rss-item-root");
    await fsp.mkdir(custom, { recursive: true });
    const root = await new RootFolderRepository(db).create({
      domain: "movie",
      path: custom,
      label: "RSS item root",
    });
    await beginVideoRootOverride(
      db,
      { domain: "movie", id: movieId },
      {
        slotKey: "2160p",
        rootFolderId: root,
        expectedRevision: 0,
        pendingMoveToken: "e".repeat(64),
      }
    );
    releases = [release("Dune.2021.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 60 * 1024 ** 3 })];
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(0);
    expect(fake.jobs.size).toBe(0);
    await settleVideoRootOverride(db, { domain: "movie", id: movieId }, "2160p", "e".repeat(64));
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(1);
    const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    expect(
      await db
        .selectFrom("movie_representations")
        .select("root_folder_id")
        .where("id", "=", grab.representation_slot_id!)
        .executeTakeFirst()
    ).toMatchObject({ root_folder_id: root });
  });

  it("binds item roots into acquisition CAS and imports the owned copy to that root after restart", async () => {
    const db = dbCtx.handle.db,
      movieId = await dualMovie(),
      ref = `movie:${movieId}`;
    const orchestrator = makeOrchestrator();
    const before = await orchestrator.resolveCurrentDecisionContext(ref, POLICY, {
      representationSlotKey: "2160p",
    });
    const custom = path.join(tmp, "library", "movies", "custom-uhd");
    await fsp.mkdir(custom, { recursive: true });
    const root = await new RootFolderRepository(db).create({
      domain: "movie",
      path: custom,
      label: "Item UHD",
    });
    await beginVideoRootOverride(
      db,
      { domain: "movie", id: movieId },
      {
        slotKey: "2160p",
        rootFolderId: root,
        expectedRevision: 0,
        pendingMoveToken: "f".repeat(64),
      }
    );
    await expect(orchestrator.validateCurrentDecisionSlot(ref, before)).rejects.toThrow("PENDING");
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    await settleVideoRootOverride(db, { domain: "movie", id: movieId }, "2160p", "f".repeat(64));
    await expect(orchestrator.validateCurrentDecisionSlot(ref, before)).rejects.toThrow("changed");
    await orchestrator.acquireItem(ref, POLICY, { trigger: "auto" });
    const grab = await db
      .selectFrom("grabs")
      .selectAll()
      .where("representation_slot_key", "=", "2160p")
      .executeTakeFirstOrThrow();
    expect(
      await db
        .selectFrom("movie_representations")
        .select("root_folder_id")
        .where("id", "=", grab.representation_slot_id!)
        .executeTakeFirst()
    ).toMatchObject({ root_folder_id: root });
    await completeDownload(grab.id, "Dune.2021.2160p.UHD.BluRay.REMUX-GRP.mkv");
    const result = await makeOrchestrator().importCompleted(grab.id);
    expect(result.status).toBe("imported");
    const imported = await db
      .selectFrom("movie_representation_files")
      .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
      .select("path")
      .where("representation_id", "=", grab.representation_slot_id!)
      .executeTakeFirstOrThrow();
    expect(path.relative(custom, imported.path).startsWith("..")).toBe(false);
    expect(await fsp.readFile(imported.path, "utf8")).toBe("x".repeat(2000));
  });

  it.each(["root_folder_id", "quality_profile_id"] as const)(
    "manual season refuses an existing episode %s mismatch without changing rows",
    async (field) => {
      const db = dbCtx.handle.db;
      const { episodeId } = await dualEpisode();
      const ep = await db
        .selectFrom("episodes")
        .selectAll()
        .where("identity_id", "=", episodeId)
        .executeTakeFirstOrThrow();
      const profile = await new RepresentationProfileRepository(db).defaultFor("series");
      const slot = profile!.slots.find((s) => s.key === "2160p")!;
      // Existing rows are immutable placement evidence, even for unmonitored episodes in a pack.
      await db
        .updateTable("episode_representations")
        .set({ root_folder_id: slot.rootFolderId, quality_profile_id: slot.qualityProfileId })
        .where("episode_identity_id", "=", episodeId)
        .where("slot_key", "=", slot.key)
        .execute();
      await db
        .updateTable("episode_representations")
        .set({ [field]: null, monitored: 0 })
        .where("episode_identity_id", "=", episodeId)
        .where("slot_key", "=", slot.key)
        .execute();
      const before = await db.selectFrom("episode_representations").selectAll().execute();
      const orchestrator = makeOrchestrator();
      const ref = `season:${ep.series_identity_id}:1`;
      const context = await orchestrator.resolveCurrentDecisionContext(ref, POLICY, {
        representationSlotKey: slot.key,
      });
      await expect(orchestrator.realizeCurrentDecisionSlot(ref, context)).rejects.toThrow(
        /differs.*current setup/i
      );
      expect(await db.selectFrom("episode_representations").selectAll().execute()).toEqual(before);
      expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
      expect(fake.jobs.size).toBe(0);
    }
  );

  it.each(["movie", "episode"] as const)(
    "RSS refuses changed root and quality for existing %s slots",
    async (kind) => {
      const db = dbCtx.handle.db;
      let ref: string;
      let repId: string;
      if (kind === "movie") {
        repId = await customKeyMovie();
        const rep = await db
          .selectFrom("movie_representations")
          .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
          .select("movie_editions.movie_identity_id")
          .where("movie_representations.id", "=", repId)
          .executeTakeFirstOrThrow();
        ref = `movie:${rep.movie_identity_id}`;
        releases = [
          release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 }),
        ];
      } else {
        const { episodeId } = await dualEpisode();
        ref = `episode:${episodeId}`;
        repId = (
          await db
            .selectFrom("episode_representations")
            .select("id")
            .where("episode_identity_id", "=", episodeId)
            .where("slot_key", "=", "2160p")
            .executeTakeFirstOrThrow()
        ).id;
        releases = [
          release("Severance.S01E01.2160p.WEB-DL.x265-GRP", { sizeBytes: 8 * 1024 ** 3 }),
        ];
      }
      const table = kind === "movie" ? "movie_representations" : "episode_representations";
      await db
        .updateTable(table)
        .set({ root_folder_id: null, quality_profile_id: "dd06d332-2fc6-4882-beb7-691c71a6b59e" })
        .where("id", "=", repId)
        .execute();
      const before = await db.selectFrom(table).selectAll().execute();
      const fixturePath = path.join(tmp, `preserved-${kind}.mkv`);
      const bytes = Buffer.from("owned synthetic original bytes");
      await fsp.writeFile(fixturePath, bytes);
      const asset = await new FileAssetRepository(db).upsertByPath({
        path: fixturePath,
        sizeBytes: bytes.length,
        importQuality: "WEBDL-1080p",
      });
      if (kind === "movie") await new MovieRepresentationRepository(db).attachFile(repId, asset.id);
      else await new EpisodeRepresentationRepository(db).attachFile(repId, asset.id);
      const rowsBefore = await db.selectFrom(table).selectAll().execute();
      const mappingTable =
        kind === "movie" ? "movie_representation_files" : "episode_representation_files";
      const mappingsBefore = await db.selectFrom(mappingTable).selectAll().execute();
      const report = await makeOrchestrator().rssSyncOnce(POLICY);
      expect(report.grabbed).toBe(0);
      expect(report.skipped.some((s) => /differs.*current setup/i.test(s.reason))).toBe(true);
      expect(await db.selectFrom(table).selectAll().execute()).toEqual(rowsBefore);
      expect(await db.selectFrom(mappingTable).selectAll().execute()).toEqual(mappingsBefore);
      expect(
        await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", asset.id)
          .executeTakeFirstOrThrow()
      ).toEqual(asset);
      expect(await fsp.readFile(fixturePath)).toEqual(bytes);
      expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
      expect(fake.jobs.size).toBe(0);
      expect(ref).toMatch(/^(movie|episode):/);
      expect(before).toHaveLength(rowsBefore.length);
      const automatic = await makeOrchestrator().acquireItem(ref, POLICY, {
        trigger: "campaign",
        representationSlot: kind === "movie" ? "uhd-slot" : "2160p",
      });
      expect(automatic.perSlot.every((entry) => !entry.result.grabbed)).toBe(true);
      expect(fake.jobs.size).toBe(0);
      expect(await db.selectFrom(table).selectAll().execute()).toEqual(rowsBefore);
    }
  );

  it("RSS configured default refuses an existing destination mismatch", async () => {
    const db = dbCtx.handle.db;
    const repId = await customKeyMovie();
    const profiles = new RepresentationProfileRepository(db);
    const profile = (await profiles.list("movie"))[0]!;
    await profiles.update(profile.id, {
      slots: [{ ...profile.slots[0]!, key: "default", clientTag: null, required: true }],
    });
    await db
      .updateTable("movie_representations")
      .set({ slot_key: "default", root_folder_id: null })
      .where("id", "=", repId)
      .execute();
    const before = await db.selectFrom("movie_representations").selectAll().execute();
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    const report = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(report.grabbed).toBe(0);
    expect(report.skipped.some((s) => /differs.*current setup/i.test(s.reason))).toBe(true);
    expect(await db.selectFrom("movie_representations").selectAll().execute()).toEqual(before);
    expect(fake.jobs.size).toBe(0);
  });

  it.each(["fetch", "capability"] as const)(
    "RSS rechecks stored placement after asynchronous %s work",
    async (boundary) => {
      const db = dbCtx.handle.db;
      const repId = await customKeyMovie();
      const profile = (await new RepresentationProfileRepository(db).list("movie"))[0]!;
      const slot = profile.slots[0]!;
      await db
        .updateTable("movie_representations")
        .set({ root_folder_id: slot.rootFolderId, quality_profile_id: slot.qualityProfileId })
        .where("id", "=", repId)
        .execute();
      let mutated = false;
      let capabilityCalls = 0;
      const mutate = async () => {
        if (!mutated) {
          mutated = true;
          await db
            .updateTable("movie_representations")
            .set({ root_folder_id: null })
            .where("id", "=", repId)
            .execute();
        }
      };
      releases = [
        release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 }),
      ];
      const report = await makeOrchestrator({
        ...(boundary === "fetch"
          ? {
              fetchReleaseFile: async () => {
                await mutate();
                return new Uint8Array();
              },
            }
          : {
              acquisitionCapability: async () => {
                if (++capabilityCalls === 2) await mutate();
                return mintTestCapability("ACQUISITION", "test.dispatch", "normal");
              },
            }),
      }).rssSyncOnce(POLICY);
      expect(mutated).toBe(true);
      expect(report.grabbed).toBe(0);
      expect(fake.jobs.size).toBe(0);
      const grabs = await db.selectFrom("grabs").selectAll().execute();
      // Mutation before initial realization produces no intent; a later mutation abandons it.
      expect(grabs.every((g) => g.status === "abandoned")).toBe(true);
      expect(
        (
          await db
            .selectFrom("movie_representations")
            .selectAll()
            .where("id", "=", repId)
            .executeTakeFirstOrThrow()
        ).root_folder_id
      ).toBeNull();
    }
  );

  it("RSS refuses an explicitly unmonitored configured default", async () => {
    const db = dbCtx.handle.db;
    const repId = await customKeyMovie();
    const profiles = new RepresentationProfileRepository(db);
    const profile = (await profiles.list("movie"))[0]!;
    await profiles.update(profile.id, {
      slots: [{ ...profile.slots[0]!, key: "default", clientTag: null, required: true }],
    });
    await db
      .updateTable("movie_representations")
      .set({ slot_key: "default", monitored: 0 })
      .where("id", "=", repId)
      .execute();
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(0);
    expect(fake.jobs.size).toBe(0);
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
  });

  it.each(["assigned", "inherited"] as const)(
    "RSS pins a compatible %s configured default",
    async (assignment) => {
      const db = dbCtx.handle.db;
      const repId = await customKeyMovie();
      const profiles = new RepresentationProfileRepository(db);
      const profile = (await profiles.list("movie"))[0]!;
      await profiles.update(profile.id, {
        slots: [{ ...profile.slots[0]!, key: "default", clientTag: null, required: true }],
      });
      await db
        .updateTable("movie_representations")
        .set({ slot_key: "default" })
        .where("id", "=", repId)
        .execute();
      if (assignment === "inherited")
        await db.updateTable("movies").set({ representation_profile_id: null }).execute();
      releases = [
        release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 }),
      ];
      expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(1);
      const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
      expect(grab.representation_slot_id).toBe(repId);
      expect(grab.representation_slot_key).toBe("default");
      expect(fake.jobs.size).toBe(1);
    }
  );

  it("RSS refuses a routing-tag edit between eligibility and context hydration", async () => {
    const db = dbCtx.handle.db;
    await customKeyMovie();
    const profiles = new RepresentationProfileRepository(db);
    const profile = (await profiles.list("movie"))[0]!;
    const orchestrator = makeOrchestrator();
    const original = orchestrator.resolveCurrentDecisionContext.bind(orchestrator);
    let changed = false;
    orchestrator.resolveCurrentDecisionContext = async (...args) => {
      if (!changed) {
        changed = true;
        await profiles.update(profile.id, {
          slots: profile.slots.map((s) =>
            s.key === "uhd-slot" ? { ...s, clientTag: "new-route" } : s
          ),
        });
      }
      return original(...args);
    };
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    const report = await orchestrator.rssSyncOnce(POLICY);
    expect(changed).toBe(true);
    expect(report.grabbed).toBe(0);
    expect(report.skipped.some((s) => /configuration changed/.test(s.reason))).toBe(true);
    expect(fake.jobs.size).toBe(0);
  });

  it("RSS rechecks monitoring after capability mint", async () => {
    const db = dbCtx.handle.db;
    const repId = await customKeyMovie();
    let calls = 0;
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    const report = await makeOrchestrator({
      acquisitionCapability: async () => {
        if (++calls === 2)
          await db
            .updateTable("movie_representations")
            .set({ monitored: 0 })
            .where("id", "=", repId)
            .execute();
        return mintTestCapability("ACQUISITION", "test.dispatch", "normal");
      },
    }).rssSyncOnce(POLICY);
    expect(calls).toBe(2);
    expect(report.grabbed).toBe(0);
    expect(fake.jobs.size).toBe(0);
    expect((await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow()).status).toBe(
      "abandoned"
    );
  });
});

it("scoped delayed Season rechecks representation monitoring after capability mint", async () => {
  const db = dbCtx.handle.db;
  const { episodeId } = await dualEpisode();
  const episode = await db
    .selectFrom("episodes")
    .select("series_identity_id")
    .where("identity_id", "=", episodeId)
    .executeTakeFirstOrThrow();
  let calls = 0;
  releases = [release("Severance.S01.2160p.WEB-DL.x265-GRP", { sizeBytes: 8 * 1024 ** 3 })];
  const result = await makeOrchestrator({
    acquisitionCapability: async () => {
      if (++calls === 2)
        await db
          .updateTable("episode_representations")
          .set({ monitored: 0 })
          .where("episode_identity_id", "=", episodeId)
          .where("slot_key", "=", "2160p")
          .execute();
      return mintTestCapability("ACQUISITION", "test.dispatch", "normal");
    },
  }).acquire(`season:${episode.series_identity_id}:1`, POLICY, {
    representationTag: "uhd",
    representationSlotKey: "2160p",
    validateCurrentSetup: true,
    persistDelay: false,
    beforeGrab: async () => true,
  });
  expect(calls).toBe(2);
  expect(result.grabbed).toBe(false);
  expect(fake.jobs.size).toBe(0);
  expect((await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow()).status).toBe(
    "abandoned"
  );
});

it.each([true, false])(
  "inherited configured default Season preserves existing bindings (mismatch %s)",
  async (mismatch) => {
    const db = dbCtx.handle.db;
    const { episodeId } = await dualEpisode();
    const episode = await db
      .selectFrom("episodes")
      .select("series_identity_id")
      .where("identity_id", "=", episodeId)
      .executeTakeFirstOrThrow();
    const profiles = new RepresentationProfileRepository(db);
    const profile = (await profiles.list("series"))[0]!;
    const slot = { ...profile.slots[0]!, key: "default", clientTag: null };
    await profiles.update(profile.id, { slots: [slot] });
    await db
      .updateTable("series")
      .set({ representation_profile_id: null })
      .where("identity_id", "=", episode.series_identity_id)
      .execute();
    await db
      .updateTable("episode_representations")
      .set({ slot_key: "default", root_folder_id: mismatch ? null : slot.rootFolderId })
      .where("episode_identity_id", "=", episodeId)
      .where("slot_key", "=", "2160p")
      .execute();
    const before = await db.selectFrom("episode_representations").selectAll().execute();
    releases = [release("Severance.S01.2160p.WEB-DL.x265-GRP", { sizeBytes: 8 * 1024 ** 3 })];
    const result = await makeOrchestrator().acquireItem(
      `season:${episode.series_identity_id}:1`,
      POLICY
    );
    expect(result.perSlot[0]!.result.grabbed).toBe(!mismatch);
    expect(fake.jobs.size).toBe(mismatch ? 0 : 1);
    expect(await db.selectFrom("episode_representations").selectAll().execute()).toEqual(before);
    if (!mismatch)
      expect(
        (await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow()).representation_slot_key
      ).toBe("default");
  }
);

describe("Release Restrictions in real RSS and Hunt representation paths", () => {
  it("RSS applies the resolved custom UHD slot profile rule rather than the caller's fallback policy", async () => {
    const db = dbCtx.handle.db;
    await customKeyMovie();
    const rule = await new ReleaseRestrictionRepository(db).create({
      name: "UHD must include Dutch",
      enabled: true,
      mode: "require",
      scope: { type: "profile", id: "a1325981-16f6-4977-bb91-8f3e1d531eee" },
      alternatives: [{ type: "phrase", value: "Dutch" }],
      preferenceScore: 0,
    });
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(0);
    expect(fake.jobs.size).toBe(0);
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    const snapshots = await db.selectFrom("decision_snapshots").selectAll().execute();
    expect(
      snapshots.some(
        (snapshot) =>
          snapshot.profile_id === "a1325981-16f6-4977-bb91-8f3e1d531eee" &&
          JSON.parse(snapshot.candidates).some(
            (candidate: { restrictionEvidence?: { ruleId: string; status: string }[] }) =>
              candidate.restrictionEvidence?.some(
                (e) => e.ruleId === rule.id && e.status === "missing"
              )
          )
      )
    ).toBe(true);
  });
  it("Hunt campaign reads current Series parent tags for both Episode representations before client dispatch", async () => {
    const db = dbCtx.handle.db;
    const { episodeId } = await dualEpisode();
    const episode = await db
      .selectFrom("episodes")
      .select("series_identity_id")
      .where("identity_id", "=", episodeId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("compat_tags")
      .values({ id: 101, label: "Dutch only", created_at: nowIso() })
      .execute();
    await db
      .insertInto("resource_tags")
      .values({
        resource_ref: `series:${episode.series_identity_id}`,
        tag_id: 101,
        created_at: nowIso(),
      })
      .execute();
    const rule = await new ReleaseRestrictionRepository(db).create({
      name: "Series requires Dutch",
      enabled: true,
      mode: "require",
      scope: { type: "tag", id: "101" },
      alternatives: [{ type: "phrase", value: "Dutch" }],
      preferenceScore: 0,
    });
    await makeOrchestrator().acquireItem(`episode:${episodeId}`, POLICY, { trigger: "campaign" });
    expect(fake.jobs.size).toBe(0);
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    const snapshots = await db.selectFrom("decision_snapshots").selectAll().execute();
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    expect(
      snapshots.every((snapshot) =>
        JSON.parse(snapshot.candidates).every(
          (candidate: {
            accepted: boolean;
            restrictionEvidence?: { ruleId: string; status: string }[];
          }) =>
            !candidate.accepted &&
            candidate.restrictionEvidence?.some(
              (e) => e.ruleId === rule.id && e.status === "missing"
            )
        )
      )
    ).toBe(true);
    await db
      .deleteFrom("resource_tags")
      .where("resource_ref", "=", `series:${episode.series_identity_id}`)
      .execute();
    await makeOrchestrator().acquireItem(`episode:${episodeId}`, POLICY, { trigger: "campaign" });
    expect(fake.jobs.size).toBe(2);
  });
});

describe("acquisition slot legacy-file safety", () => {
  it.each([
    ["movie", "default"],
    ["episode", "default"],
    ["movie", "1080p"],
    ["episode", "1080p"],
    ["season", "1080p"],
  ] as const)(
    "holds %s requests for %s when a live file has no representation mapping",
    async (kind, slotKey) => {
      const db = dbCtx.handle.db;
      const movieRepo = new MovieRepository(db);
      const seriesRepo = new SeriesRepository(db);
      const itemId =
        kind === "movie"
          ? await movieRepo.create({ title: "Legacy Movie" })
          : await seriesRepo.create({ title: "Legacy Series" });
      let episodeId: string | undefined;
      if (kind !== "movie") {
        await seriesRepo.addSeason(itemId, 1);
        episodeId = await seriesRepo.addEpisode(itemId, { seasonNumber: 1, episodeNumber: 1 });
      }
      const profileId = await new RepresentationProfileRepository(db).create({
        name: "Assigned default",
        domain: kind === "movie" ? "movie" : "series",
        slots: [
          {
            key: slotKey,
            label: slotKey,
            qualityProfileId: null,
            rootFolderId: null,
            clientTag: null,
            required: true,
          },
          ...(slotKey === "1080p"
            ? [{
                key: "2160p",
                label: "UHD",
                qualityProfileId: null,
                rootFolderId: null,
                clientTag: null,
                required: true,
              }]
            : []),
        ],
      });
      await db
        .updateTable(kind === "movie" ? "movies" : "series")
        .set({ representation_profile_id: profileId })
        .where("identity_id", "=", itemId)
        .execute();
      const asset = await new FileAssetRepository(db).upsertByPath({
        path: path.join(tmp, "legacy-file.mkv"),
        sizeBytes: 1234,
        importQuality: "WEBDL-1080p",
      });
      if (kind === "movie") {
        const movie = await movieRepo.get(itemId);
        await movieRepo.attachFile(movie!.editions[0]!.id, asset.id);
      } else
        await db
          .insertInto("episode_file_mappings")
          .values({ episode_identity_id: episodeId!, file_asset_id: asset.id })
          .execute();
      const orchestrator = makeOrchestrator();
      const ref = kind === "movie" ? `movie:${itemId}`
        : kind === "season" ? `season:${itemId}:1` : `episode:${episodeId}`;
      const context = await orchestrator.resolveCurrentDecisionContext(ref, POLICY, {
        representationSlotKey: slotKey,
      });
      await expect(orchestrator.realizeCurrentDecisionSlot(ref, context)).rejects.toThrow(
        /unrepresented|representation mapping/i
      );
      await expect(orchestrator.validateCurrentDecisionSlot(ref, context)).rejects.toThrow(
        /representation mapping/i
      );
      expect(
        await db
          .selectFrom(kind === "movie" ? "movie_representations" : "episode_representations")
          .select("id")
          .execute()
      ).toEqual([]);
      expect(
        await db.selectFrom("file_assets").selectAll().where("id", "=", asset.id).executeTakeFirst()
      ).toEqual(asset);
      expect(await db.selectFrom("grabs").select("id").execute()).toEqual([]);
    }
  );
});

describe("V4-C3 durable representation identity — profile-edit-during-flight (movie)", () => {
  it("UHD grab imports into its original slot after clientTag+key edit; HD untouched; no fallback", async () => {
    const db = dbCtx.handle.db;
    const movieId = await dualMovie();
    await makeOrchestrator().acquireItem(`movie:${movieId}`, POLICY, { trigger: "auto" });

    const uhdGrab = await db
      .selectFrom("grabs")
      .selectAll()
      .where("representation_slot_key", "=", "2160p")
      .executeTakeFirstOrThrow();
    // the durable identity was persisted at dispatch — a realized-rep UUID, not the mutable clientTag
    expect(uhdGrab.representation_slot_id).toBeTruthy();
    const uhdRepId = uhdGrab.representation_slot_id!;

    // ADVERSARIAL: rename the UHD slot's clientTag AND key mid-flight. The old resolver matched
    // `(clientTag ?? key) === grab.representation_slot` against the CURRENT profile and would now miss.
    await sabotageUhdSlot("movie");

    // RESTART: a fresh orchestrator, nothing cached — it must resolve purely from the durable grab row.
    await completeDownload(uhdGrab.id, "Dune.2021.2160p.UHD.BluRay.REMUX-GRP.mkv");
    const result = await makeOrchestrator().importCompleted(uhdGrab.id);

    expect(result.status).toBe("imported");
    const files = (await db.selectFrom("file_assets").select("path").execute()).map((f) =>
      f.path.replace(/\\/g, "/")
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toContain("movies-4k"); // landed in the UHD root captured at dispatch, not edition root
    // the ORIGINAL realized UHD rep is filled; HD rep has no file
    const uhdRep = await db
      .selectFrom("movie_representations")
      .selectAll()
      .where("id", "=", uhdRepId)
      .executeTakeFirstOrThrow();
    expect(uhdRep.status).toBe("filled");
    expect(uhdRep.slot_key).toBe("2160p"); // the realized row's key is immutable — the edit did not touch it
    const uhdFiles = await db
      .selectFrom("movie_representation_files")
      .select("file_asset_id")
      .where("representation_id", "=", uhdRepId)
      .execute();
    expect(uhdFiles).toHaveLength(1);
    const hdRep = await db
      .selectFrom("movie_representations")
      .selectAll()
      .where("slot_key", "=", "1080p")
      .executeTakeFirst();
    if (hdRep) {
      const hdFiles = await db
        .selectFrom("movie_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", hdRep.id)
        .execute();
      expect(hdFiles).toHaveLength(0);
    }
  });

  it("FAIL CLOSED: if the durable UHD rep is deleted before import, the import fails — never edition fallback", async () => {
    const db = dbCtx.handle.db;
    const movieId = await dualMovie();
    await makeOrchestrator().acquireItem(`movie:${movieId}`, POLICY, { trigger: "auto" });
    const uhdGrab = await db
      .selectFrom("grabs")
      .selectAll()
      .where("representation_slot_key", "=", "2160p")
      .executeTakeFirstOrThrow();

    // delete the realized rep the grab's durable id points at → unresolvable
    await db
      .deleteFrom("movie_representations")
      .where("id", "=", uhdGrab.representation_slot_id!)
      .execute();

    await completeDownload(uhdGrab.id, "Dune.2021.2160p.UHD.BluRay.REMUX-GRP.mkv");
    const result = await makeOrchestrator().importCompleted(uhdGrab.id);

    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/no longer exists|refusing/i);
    // NOTHING was placed (no edition-level fallback)
    const files = await db.selectFrom("file_assets").selectAll().execute();
    expect(files).toHaveLength(0);
    const grab = await db
      .selectFrom("grabs")
      .select("status")
      .where("id", "=", uhdGrab.id)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("failed");
  });
});

describe("V4-C3 durable representation identity — profile-edit-during-flight (episode)", () => {
  it("UHD episode grab imports into its original slot after clientTag+key edit; HD untouched", async () => {
    const db = dbCtx.handle.db;
    const { episodeId } = await dualEpisode();
    await makeOrchestrator().acquireItem(`episode:${episodeId}`, POLICY, { trigger: "auto" });

    const uhdGrab = await db
      .selectFrom("grabs")
      .selectAll()
      .where("representation_slot_key", "=", "2160p")
      .executeTakeFirstOrThrow();
    expect(uhdGrab.representation_slot_id).toBeTruthy();

    await sabotageUhdSlot("series");

    await completeDownload(uhdGrab.id, "Severance.S01E01.2160p.WEB-DL.x265-GRP.mkv");
    const result = await makeOrchestrator().importCompleted(uhdGrab.id);

    expect(result.status).toBe("imported");
    const files = (await db.selectFrom("file_assets").select("path").execute()).map((f) =>
      f.path.replace(/\\/g, "/")
    );
    expect(files).toHaveLength(1);
    expect(files[0]).toContain("tv"); // placed under a series root, not lost
    // the original UHD episode rep (slot_key 2160p) is filled; HD rep holds no file
    const reps = new EpisodeRepresentationRepository(db);
    const uhdRep = (await reps.slotsForEpisode(episodeId)).find((r) => r.slot_key === "2160p")!;
    const uhdFiles = await reps.liveFiles(uhdRep.id);
    expect(uhdFiles).toHaveLength(1);
    const hdRep = (await reps.slotsForEpisode(episodeId)).find((r) => r.slot_key === "1080p")!;
    const hdFiles = await reps.liveFiles(hdRep.id);
    expect(hdFiles).toHaveLength(0);
  });
});

/**
 * V4-C3 Phase P — RSS routes by DESIRED representation (quality-eligibility), NOT by the release
 * resolution key, and FAILS CLOSED for a multi-representation item it cannot route. Uses CUSTOM slot
 * keys (key ≠ "2160p", clientTag ≠ "2160p") so a resolution-key match would MISS — only quality-driven
 * routing can hit them.
 */
async function customKeyMovie(opts: { monitorHd?: boolean } = {}): Promise<string> {
  const db = dbCtx.handle.db;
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
  // slot KEYS and clientTags are deliberately NOT "2160p"/"1080p" — routing must be quality-driven.
  const profileId = await profiles.create({
    name: "CustomDual",
    domain: "movie",
    isDefault: true,
    slots: [
      {
        key: "uhd-slot",
        label: "UHD",
        qualityProfileId: "a1325981-16f6-4977-bb91-8f3e1d531eee",
        rootFolderId: root4k,
        clientTag: "u",
        required: false,
      },
      {
        key: "hd-slot",
        label: "HD",
        qualityProfileId: "dd06d332-2fc6-4882-beb7-691c71a6b59e",
        rootFolderId: rootHd,
        clientTag: "h",
        required: false,
      },
    ],
  });
  const movieId = await new MovieRepository(db).create({
    title: "Arrival",
    year: 2016,
    status: "released",
  });
  await db
    .updateTable("movies")
    .set({ representation_profile_id: profileId, monitored: 1 })
    .where("identity_id", "=", movieId)
    .execute();
  // monitor the UHD slot (a Radarr-4K persona); optionally HD too
  const edition = (await new MovieRepository(db).get(movieId))!.editions.find((e) => e.isDefault)!;
  const mreps = new MovieRepresentationRepository(db);
  const uhdRepId = await mreps.ensureSlot({
    editionId: edition.id,
    slotKey: "uhd-slot",
    monitored: true,
    rootFolderId: root4k,
    qualityProfileId: "a1325981-16f6-4977-bb91-8f3e1d531eee",
  });
  if (opts.monitorHd)
    await mreps.ensureSlot({
      editionId: edition.id,
      slotKey: "hd-slot",
      monitored: true,
      rootFolderId: rootHd,
      qualityProfileId: "dd06d332-2fc6-4882-beb7-691c71a6b59e",
    });
  return uhdRepId; // return the durable UHD rep id for assertions
}

describe("V4-C3 Phase P — RSS routes by desired representation, not release resolution", () => {
  it("test 1: a 2160p RSS release routes to the CUSTOM-keyed UHD slot (key != 2160p) by quality-eligibility, with durable identity", async () => {
    const db = dbCtx.handle.db;
    const uhdRepId = await customKeyMovie();
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    const report = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(report.grabbed).toBe(1);
    const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    // the grab carries the CUSTOM canonical slot key + the durable realized-rep id (NOT "2160p")
    expect(grab.representation_slot_key).toBe("uhd-slot");
    expect(grab.representation_slot_id).toBe(uhdRepId);
  });

  it("test 2: with HD + custom UHD both monitored, a 2160p release targets ONLY the UHD slot (HD policy rejects 2160p)", async () => {
    const db = dbCtx.handle.db;
    await customKeyMovie({ monitorHd: true });
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    const report = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(report.grabbed).toBe(1); // exactly one grab, for the UHD slot only
    const grabs = await db.selectFrom("grabs").selectAll().execute();
    expect(grabs).toHaveLength(1);
    expect(grabs[0]!.representation_slot_key).toBe("uhd-slot");
  });

  it("test 3: renaming the profile slot key/clientTag after the RSS grab does not detach it — durable identity is stable", async () => {
    const db = dbCtx.handle.db;
    const uhdRepId = await customKeyMovie();
    releases = [release("Arrival.2016.2160p.UHD.BluRay.REMUX-GRP", { sizeBytes: 50 * 1024 ** 3 })];
    await makeOrchestrator().rssSyncOnce(POLICY);
    const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    // rename the slot key AND clientTag in the profile
    const profiles = new RepresentationProfileRepository(db);
    const [prof] = await profiles.list("movie");
    await profiles.update(prof!.id, {
      slots: prof!.slots.map((s) =>
        s.key === "uhd-slot" ? { ...s, key: "renamed", clientTag: "changed" } : s
      ),
    });
    // the grab's durable id still resolves the ORIGINAL realized rep (slot_key "uhd-slot")
    const rep = await db
      .selectFrom("movie_representations")
      .selectAll()
      .where("id", "=", grab.representation_slot_id!)
      .executeTakeFirstOrThrow();
    expect(rep.id).toBe(uhdRepId);
    expect(rep.slot_key).toBe("uhd-slot");
  });

  it("test 4: FAIL CLOSED — a multi-rep item whose release matches NO monitored eligible slot is SKIPPED, never a non-slotted grab", async () => {
    const db = dbCtx.handle.db;
    await customKeyMovie(); // ONLY the UHD slot (qp-uhd, 2160) is monitored; HD slot is not
    // a 1080p release passes the default policy (so it reaches representation routing) but the only
    // MONITORED slot (UHD) does not accept 1080p → no eligible monitored slot → must FAIL CLOSED.
    releases = [release("Arrival.2016.1080p.BluRay.x264-GRP", { sizeBytes: 8 * 1024 ** 3 })];
    const report = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(report.grabbed).toBe(0);
    expect(report.skipped.some((s) => /representation unresolved/.test(s.reason))).toBe(true);
    // CRITICAL: no grab at all — never a non-slotted grab that would edition-recycle the sibling
    const grabs = await db.selectFrom("grabs").selectAll().execute();
    expect(grabs).toHaveLength(0);
  });
});

describe("local import into a representation slot (TODO 49/140)", () => {
  it.each(["split", "override", "merged"] as const)(
    "realizes an absent optional slot with configured quality and effective roots (%s)",
    async (placement) => {
      const movieId = await dualMovie();
      const db = dbCtx.handle.db;
      const profiles = new RepresentationProfileRepository(db);
      const profile = (await profiles.list("movie"))[0]!;
      const hd = profile.slots.find((slot) => slot.key === "1080p")!;
      const uhd = profile.slots.find((slot) => slot.key === "2160p")!;
      await profiles.update(profile.id, { slots: [hd, { ...uhd, required: false }] });
      const movie = await new MovieRepository(db).get(movieId);
      const edition = movie!.editions.find((entry) => entry.isDefault) ?? movie!.editions[0]!;
      const reps = new MovieRepresentationRepository(db);
      const primaryId = await reps.ensureSlot({
        editionId: edition.id,
        slotKey: hd.key,
        qualityProfileId: hd.qualityProfileId,
        rootFolderId: hd.rootFolderId,
      });
      const primaryPath = path.join(tmp, "library", "movies", "retained-primary.mkv");
      await fsp.mkdir(path.dirname(primaryPath), { recursive: true });
      await fsp.writeFile(primaryPath, "retained primary bytes");
      const primaryFile = await new FileAssetRepository(db).upsertByPath({
        path: primaryPath,
        ...(await statIdentity(primaryPath)),
      });
      await new MovieRepository(db).attachFile(edition.id, primaryFile.id);
      await reps.attachFile(primaryId, primaryFile.id);
      const primaryBefore = await db
        .selectFrom("movie_representations")
        .selectAll()
        .where("id", "=", primaryId)
        .executeTakeFirstOrThrow();
      const primaryMappings = await db
        .selectFrom("movie_representation_files")
        .selectAll()
        .where("representation_id", "=", primaryId)
        .execute();
      let configuredRoot = uhd.rootFolderId;
      if (placement === "override") {
        configuredRoot = await new RootFolderRepository(db).create({
          domain: "movie",
          label: "Private secondary override",
          path: path.join(tmp, "library", "item-secondary"),
        });
        await beginVideoRootOverride(
          db,
          { domain: "movie", id: movieId },
          {
            slotKey: uhd.key,
            rootFolderId: configuredRoot,
            expectedRevision: 0,
            pendingMoveToken: "a".repeat(64),
          }
        );
        await settleVideoRootOverride(
          db,
          { domain: "movie", id: movieId },
          uhd.key,
          "a".repeat(64)
        );
      }
      if (placement === "merged")
        await db
          .insertInto("app_settings")
          .values({ key: "representation.placement", value: "merged", updated_at: nowIso() })
          .execute();
      expect(
        await db
          .selectFrom("movie_representations")
          .select("id")
          .where("edition_id", "=", edition.id)
          .where("slot_key", "=", uhd.key)
          .execute()
      ).toEqual([]);
      const source = path.join(tmp, "downloads", "Dune.2021.2160p.mkv");
      await fsp.writeFile(source, "synthetic optional secondary bytes");
      const imported = await makeOrchestrator().importLocalMovieRepresentation({
        movieId,
        slotKey: uhd.key,
        sourcePath: source,
        preserveSource: false,
        correlationId: `lazy-secondary-${placement}`,
      });
      expect(imported, imported.reason ?? undefined).toMatchObject({ status: "imported" });
      const realized = await db
        .selectFrom("movie_representations")
        .selectAll()
        .where("edition_id", "=", edition.id)
        .where("slot_key", "=", uhd.key)
        .executeTakeFirstOrThrow();
      expect(realized).toMatchObject({
        quality_profile_id: uhd.qualityProfileId,
        root_folder_id: configuredRoot,
        status: "filled",
      });
      const expectedRoot = await new RootFolderRepository(db).get(
        (placement === "merged" ? hd.rootFolderId : configuredRoot)!
      );
      expect(path.relative(expectedRoot!.path, imported.targetPath!)).not.toMatch(
        /^\.\.(?:[\\/]|$)/
      );
      expect(path.isAbsolute(path.relative(expectedRoot!.path, imported.targetPath!))).toBe(false);
      expect(await fsp.readFile(imported.targetPath!, "utf8")).toBe(
        "synthetic optional secondary bytes"
      );
      const plans = await db.selectFrom("import_plans").selectAll().execute();
      expect(plans).toHaveLength(1);
      expect(plans[0]!.status).toBe("completed");
      const operations = await db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", plans[0]!.id)
        .execute();
      expect(operations.length).toBeGreaterThan(0);
      expect(operations.every((operation) => operation.state === "done")).toBe(true);
      expect(operations.some((operation) => operation.target_path === imported.targetPath)).toBe(
        true
      );
      expect(
        await db
          .selectFrom("movie_representations")
          .selectAll()
          .where("id", "=", primaryId)
          .executeTakeFirstOrThrow()
      ).toEqual(primaryBefore);
      expect(
        await db
          .selectFrom("movie_representation_files")
          .selectAll()
          .where("representation_id", "=", primaryId)
          .execute()
      ).toEqual(primaryMappings);
      expect(await fsp.readFile(primaryPath, "utf8")).toBe("retained primary bytes");
      await fsp.writeFile(source, "second import must stay private");
      expect(
        (
          await makeOrchestrator().importLocalMovieRepresentation({
            movieId,
            slotKey: uhd.key,
            sourcePath: source,
            preserveSource: false,
            correlationId: "lazy-secondary-filled",
          })
        ).status
      ).toBe("refused");
      expect(await fsp.readFile(source, "utf8")).toBe("second import must stay private");
      expect(await fsp.readFile(imported.targetPath!, "utf8")).toBe(
        "synthetic optional secondary bytes"
      );
      expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
    }
  );

  it.each(["unknown-slot", "missing-profile", "dangling-profile"] as const)(
    "refuses new local realization with %s without inventory or journal effects",
    async (reason) => {
      const movieId = await dualMovie();
      const db = dbCtx.handle.db;
      if (reason === "missing-profile") {
        await db
          .updateTable("movies")
          .set({ representation_profile_id: null })
          .where("identity_id", "=", movieId)
          .execute();
        await db.updateTable("representation_profiles").set({ is_default: 0 }).execute();
      }
      if (reason === "dangling-profile")
        await db
          .updateTable("movies")
          .set({ representation_profile_id: randomUUID() })
          .where("identity_id", "=", movieId)
          .execute();
      const source = path.join(tmp, "downloads", "private-local.mkv");
      await fsp.writeFile(source, "private unreviewable source");
      expect(
        (
          await makeOrchestrator().importLocalMovieRepresentation({
            movieId,
            slotKey: reason === "unknown-slot" ? "unconfigured" : "2160p",
            sourcePath: source,
            preserveSource: false,
            correlationId: "lazy-invalid",
          })
        ).status
      ).toBe("refused");
      expect(await db.selectFrom("movie_representations").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
      expect(await fsp.readFile(source, "utf8")).toBe("private unreviewable source");
    }
  );

  it.each([true, false])(
    "preserves an existing key row after profile edit, including captured null root (%s)",
    async (nullRoot) => {
      const movieId = await dualMovie();
      const db = dbCtx.handle.db;
      const movie = await new MovieRepository(db).get(movieId);
      const profile = (await new RepresentationProfileRepository(db).list("movie"))[0]!;
      const uhd = profile.slots.find((slot) => slot.key === "2160p")!;
      const repId = await new MovieRepresentationRepository(db).ensureSlot({
        editionId: movie!.editions[0]!.id,
        slotKey: uhd.key,
        qualityProfileId: null,
        rootFolderId: nullRoot ? null : uhd.rootFolderId,
      });
      const before = await db
        .selectFrom("movie_representations")
        .selectAll()
        .where("id", "=", repId)
        .executeTakeFirstOrThrow();
      await sabotageUhdSlot("movie");
      const resolved = await makeOrchestrator().movieSlotTarget({
        movieId,
        slotKey: uhd.key,
        sourcePath: path.join(tmp, "downloads", "Dune.2021.2160p.mkv"),
      });
      expect(resolved).toMatchObject({ ok: true, representationId: repId });
      expect(
        await db
          .selectFrom("movie_representations")
          .selectAll()
          .where("id", "=", repId)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
    }
  );

  it("places a local file into exactly the requested slot and never replaces a filled one", async () => {
    const movieId = await dualMovie();
    const db = dbCtx.handle.db;
    const staging = path.join(tmp, "staging");
    await fsp.mkdir(staging, { recursive: true });
    const source = path.join(staging, "Dune.2021.1080p.x265.mkv");
    await fsp.writeFile(source, "y".repeat(3000));
    const orchestrator = makeOrchestrator();
    const result = await orchestrator.importLocalMovieRepresentation({
      movieId,
      slotKey: "1080p",
      sourcePath: source,
      preserveSource: false,
      correlationId: "local-test",
    });
    expect(result).toMatchObject({ status: "imported" });
    expect(
      path.resolve(result.targetPath!).startsWith(path.resolve(tmp, "library", "movies") + path.sep)
    ).toBe(true);
    expect(await fsp.readFile(result.targetPath!, "utf8")).toBe("y".repeat(3000));
    const movie = await new MovieRepository(db).get(movieId);
    const edition = movie!.editions.find((e) => e.isDefault) ?? movie!.editions[0]!;
    const bound = await db
      .selectFrom("movie_representation_files as f")
      .innerJoin("movie_representations as r", "r.id", "f.representation_id")
      .select(["r.slot_key", "f.file_asset_id"])
      .where("r.edition_id", "=", edition.id)
      .execute();
    expect(bound).toEqual([{ slot_key: "1080p", file_asset_id: result.fileAssetId }]);

    const again = path.join(staging, "Dune.2021.1080p.other.mkv");
    await fsp.writeFile(again, "z");
    const refused = await orchestrator.importLocalMovieRepresentation({
      movieId,
      slotKey: "1080p",
      sourcePath: again,
      preserveSource: false,
      correlationId: "local-test-2",
    });
    expect(refused.status).toBe("refused");
    expect(await fsp.readFile(again, "utf8")).toBe("z");
  });
});

describe("RSS video title identity", () => {
  it("uses a unique year to distinguish a remake from the original film", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    await movies.create({ title: "Dune", year: 1984, status: "released" });
    const id = await movies.create({ title: "Dune", year: 2021, status: "released" });
    releases = [release("Dune.2021.1080p.WEB-DL.x264-GRP")];
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(1);
    const grab = await dbCtx.handle.db.selectFrom("grabs").select("resource_ref").executeTakeFirstOrThrow();
    expect(grab.resource_ref).toBe(`movie:${id}`);
  });

  it("does not choose the first of two films with the same title and year", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    for (const title of ["Cross Road", "Cross-Road"])
      await movies.create({ title, year: 2020, status: "released" });
    releases = [release("Cross.Road.2020.1080p.WEB-DL.x264-GRP")];
    const report = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(report.skipped.some((s) => /ambiguous movie title/.test(s.reason))).toBe(true);
    expect(report.grabbed).toBe(0);
    expect(fake.jobs.size).toBe(0);
  });

  it("does not choose the first of two shows with the same title and year", async () => {
    const series = new SeriesRepository(dbCtx.handle.db);
    for (const title of ["Cross Road", "Cross-Road"]) {
      const id = await series.create({ title, year: 2020 });
      await series.addSeason(id, 1);
      await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 1 });
    }
    releases = [release("Cross.Road.2020.S01E01.1080p.WEB-DL.x264-GRP", { categories: [5000] })];
    const report = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(report.skipped.some((s) => /ambiguous series title/.test(s.reason))).toBe(true);
    expect(report.grabbed).toBe(0);
    expect(fake.jobs.size).toBe(0);
  });

  it("keeps non-Latin titles separate when a year alone cannot identify the film", async () => {
    const movies = new MovieRepository(dbCtx.handle.db);
    await movies.create({ title: "東京", year: 2020, status: "released" });
    const id = await movies.create({ title: "雪国", year: 2020, status: "released" });
    releases = [release("雪国.2020.1080p.WEB-DL.x264-GRP")];
    const report = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(report.grabbed).toBe(1);
    const grab = await dbCtx.handle.db.selectFrom("grabs").select("resource_ref").executeTakeFirstOrThrow();
    expect(grab.resource_ref).toBe(`movie:${id}`);
  });
});

describe("A15 RSS series matching", () => {
  async function twoOffices() {
    const series = new SeriesRepository(dbCtx.handle.db);
    const ids: Record<"uk" | "us", { seriesId: string; episodes: string[] }> = {
      uk: { seriesId: "", episodes: [] },
      us: { seriesId: "", episodes: [] },
    };
    for (const [key, year] of [
      ["uk", 2001],
      ["us", 2005],
    ] as const) {
      const seriesId = await series.create({ title: "The Office", year });
      await series.addSeason(seriesId, 1);
      ids[key].seriesId = seriesId;
      for (let e = 1; e <= 2; e++)
        ids[key].episodes.push(
          await series.addEpisode(seriesId, {
            seasonNumber: 1,
            episodeNumber: e,
            title: `Episode ${e}`,
            airDate: "2020-01-01",
          })
        );
    }
    return ids;
  }

  it("fails closed on a same-titled show without a year and picks the show by its title year", async () => {
    const db = dbCtx.handle.db;
    const ids = await twoOffices();
    releases = [release("The.Office.S01E01.1080p.WEB-DL.x264-GRP", { categories: [5000] })];
    const ambiguous = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(ambiguous.grabbed).toBe(0);
    expect(ambiguous.skipped.some((s) => /ambiguous series title/.test(s.reason))).toBe(true);
    expect(await db.selectFrom("grabs").selectAll().execute()).toHaveLength(0);

    releases = [release("The.Office.2005.S01E01.1080p.WEB-DL.x264-GRP", { categories: [5000] })];
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(1);
    const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    expect(grab.resource_ref).toBe(`episode:${ids.us.episodes[0]}`);

    // A year that matches neither show never falls back to one of them.
    releases = [release("The.Office.1999.S01E02.1080p.WEB-DL.x264-GRP", { categories: [5000] })];
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(0);
  });

  it("maps a multi-episode release only when every carried episode is a known monitored episode", async () => {
    const db = dbCtx.handle.db;
    const series = new SeriesRepository(db);
    const seriesId = await series.create({ title: "Duo Show", year: 2010 });
    await series.addSeason(seriesId, 1);
    const e1 = await series.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "One",
      airDate: "2020-01-01",
    });
    const e2 = await series.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber: 2,
      title: "Two",
      airDate: "2020-01-01",
      monitored: false,
    });
    releases = [release("Duo.Show.S01E01E02.1080p.WEB-DL.x264-DUO", { categories: [5000] })];
    const refused = await makeOrchestrator().rssSyncOnce(POLICY);
    expect(refused.grabbed).toBe(0);
    expect(refused.skipped.some((s) => /multi-episode release refused/.test(s.reason))).toBe(true);

    await db.updateTable("episodes").set({ monitored: 1 }).where("identity_id", "=", e2).execute();
    releases = [release("Duo.Show.S01E01E02.1080p.WEB-DL.x264-DUO2", { categories: [5000] })];
    expect((await makeOrchestrator().rssSyncOnce(POLICY)).grabbed).toBe(1);
    const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    // Import maps the multi-episode file onto every episode it carries (as manual import does).
    expect(grab.resource_ref).toBe(`episode:${e1}`);
  });
});
