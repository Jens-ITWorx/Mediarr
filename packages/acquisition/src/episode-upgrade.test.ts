import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import {
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  EpisodeRepresentationRepository,
} from "@mediarr/domain";
import {
  capabilityTable,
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
import type { DecisionPolicy } from "@mediarr/release-engine";
import { AcquisitionOrchestrator } from "./orchestrator.js";
import { mintTestCapability } from "@mediarr/effects/testing";

/** Slot-local acquisition policy and filesystem placement regressions. */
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
function makeOrchestrator(): AcquisitionOrchestrator {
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
      if (id === "qp-uhd")
        return {
          ...POLICY,
          allowedQualities: ["WEBDL-2160p", "Bluray-2160p", "Remux-2160p"],
          cutoff: "Bluray-2160p",
        };
      if (id === "qp-hd")
        return {
          ...POLICY,
          allowedQualities: ["WEBDL-1080p", "Bluray-1080p"],
          cutoff: "Bluray-1080p",
        };
      return POLICY;
    },
  });
}

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-c3-"));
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
        qualityProfileId: "qp-uhd",
        rootFolderId: root4k,
        clientTag: "uhd",
        required: true,
      },
      {
        key: "1080p",
        label: "1080p",
        qualityProfileId: "qp-hd",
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
    qualityProfileId: "qp-uhd",
  });
  await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "1080p",
    monitored: true,
    rootFolderId: rootHd,
    qualityProfileId: "qp-hd",
  });
  releases = [
    release("Severance.S01E01.2160p.WEB-DL.x265-GRP", { sizeBytes: 8 * 1024 ** 3 }),
    release("Severance.S01E01.1080p.WEB-DL.x264-GRP", { sizeBytes: 3 * 1024 ** 3 }),
  ];
  return { episodeId };
}

describe("episode representation upgrades and placement", () => {
  it("upgrades a filled movie slot below cutoff and stops when cutoff is met", async () => {
    const db = dbCtx.handle.db;
    await new RepresentationProfileRepository(db).create({
      name: "Movie HD",
      domain: "movie",
      isDefault: true,
      slots: [
        {
          key: "1080p",
          label: "HD",
          rootFolderId: null,
          qualityProfileId: "qp-hd",
          clientTag: "hd",
          required: true,
        },
      ],
    });
    const movieId = await new MovieRepository(db).create({ title: "Dune", year: 2021 });
    const resource = `movie:${movieId}`;
    releases = [release("Dune.2021.PROPER.1080p.WEB-DL.x264-GRP")];
    const first = (await makeOrchestrator().acquireItem(resource, POLICY)).perSlot[0]!.result;
    expect(first.grabbed).toBe(true);
    await completeDownload(first.grabId!, "Dune.2021.PROPER.1080p.WEB-DL.x264-GRP.mkv");
    expect((await makeOrchestrator().importCompleted(first.grabId!)).status).toBe("imported");
    expect(
      (await makeOrchestrator().resolveTarget(resource, "hd"))?.target.currentRevisions
    ).toEqual([{ proper: true, repack: false, real: false, version: 1 }]);
    expect(
      (await db.selectFrom("file_assets").select("import_revision").executeTakeFirstOrThrow())
        .import_revision
    ).toBe('{"proper":true,"repack":false,"real":false,"version":1}');
    releases = [release("Dune.2021.1080p.BluRay.x264-NEW")];
    const upgrade = (await makeOrchestrator().acquireItem(resource, POLICY)).perSlot[0]!.result;
    expect(upgrade.grabbed).toBe(true);
    await completeDownload(upgrade.grabId!, "Dune.2021.1080p.BluRay.x264-NEW.mkv");
    expect((await makeOrchestrator().importCompleted(upgrade.grabId!)).status).toBe("imported");
    expect(
      (await makeOrchestrator().acquireItem(resource, POLICY)).perSlot[0]!.result.grabbed
    ).toBe(false);
    expect(await db.selectFrom("grabs").select("id").execute()).toHaveLength(2);
  });
  it("imports split roots and upgrades only the eligible slot below cutoff", async () => {
    const db = dbCtx.handle.db;
    const { episodeId } = await dualEpisode();
    const resource = `episode:${episodeId}`;
    await makeOrchestrator().acquireItem(resource, POLICY);
    for (const grab of await db.selectFrom("grabs").selectAll().execute()) {
      await completeDownload(grab.id, `${grab.release_title}.mkv`);
      const result = await makeOrchestrator().importCompleted(grab.id);
      expect(result.status).toBe("imported");
      expect(result.importedFiles[0]).toContain(
        `library/${grab.representation_slot_key === "2160p" ? "tv-4k" : "tv"}/`
      );
    }
    expect((await makeOrchestrator().resolveTarget(resource, "hd"))?.target.currentQuality).toBe(
      "WEBDL-1080p"
    );
    expect((await makeOrchestrator().resolveTarget(resource, "uhd"))?.target.currentQuality).toBe(
      "WEBDL-2160p"
    );
    releases = [release("Severance.S01E01.1080p.BluRay.x264-NEW")];
    const upgraded = await makeOrchestrator().acquireItem(resource, POLICY);
    expect(upgraded.perSlot.find((s) => s.slot === "1080p")?.result.grabbed).toBe(true);
    expect(upgraded.perSlot.find((s) => s.slot === "2160p")?.result.grabbed).toBe(false);
    const blocked = await makeOrchestrator().acquire(
      resource,
      { ...POLICY, upgradesAllowed: false },
      { representationTag: "hd" }
    );
    expect(blocked.grabbed).toBe(false);
    const atCutoff = await makeOrchestrator().acquire(resource, POLICY, {
      representationTag: "hd",
    });
    expect(atCutoff.grabbed).toBe(false);
    await db.updateTable("file_assets").set({ missing_since: nowIso() }).execute();
    expect(
      (await makeOrchestrator().resolveTarget(resource, "hd"))?.target.currentQuality
    ).toBeUndefined();
  });

  it("keeps equal-quality merged representations distinct and respects unmonitoring", async () => {
    const db = dbCtx.handle.db;
    const { episodeId } = await dualEpisode();
    await db
      .insertInto("app_settings")
      .values({ key: "representation.placement", value: "merged", updated_at: nowIso() })
      .execute();
    const profile = await db
      .selectFrom("representation_profiles")
      .selectAll()
      .where("domain", "=", "series")
      .executeTakeFirstOrThrow();
    const slots = JSON.parse(profile.slots);
    for (const slot of slots) slot.qualityProfileId = "qp-hd";
    await db
      .updateTable("representation_profiles")
      .set({ slots: JSON.stringify(slots) })
      .where("id", "=", profile.id)
      .execute();
    // Build a consistent equal-quality fixture before any files/grabs exist. Production
    // acquisition must refuse an existing row's policy drift rather than rewriting it.
    await db
      .updateTable("episode_representations")
      .set({ quality_profile_id: "qp-hd" })
      .where("episode_identity_id", "=", episodeId)
      .execute();
    releases = [release("Severance.S01E01.1080p.WEB-DL.x264-GRP")];
    await makeOrchestrator().acquireItem(`episode:${episodeId}`, POLICY);
    const paths: string[] = [];
    for (const grab of await db.selectFrom("grabs").selectAll().execute()) {
      await completeDownload(grab.id, `${grab.release_title}.mkv`);
      const result = await makeOrchestrator().importCompleted(grab.id);
      expect(result.status).toBe("imported");
      paths.push(...result.importedFiles);
    }
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(2);
    expect(new Set(paths.map((p) => path.dirname(p))).size).toBe(1);
    await db
      .updateTable("episode_representations")
      .set({ monitored: 0 })
      .where("episode_identity_id", "=", episodeId)
      .where("slot_key", "=", "1080p")
      .execute();
    releases = [release("Severance.S01E01.1080p.BluRay.x264-NEW")];
    const next = await makeOrchestrator().acquireItem(`episode:${episodeId}`, POLICY);
    expect(next.perSlot.some((s) => s.slot === "1080p")).toBe(false);
  });
});

it.each([
  { files: ["Severance.S01E02.1080p.WEB-DL.mkv"], accepted: false },
  { files: ["Severance.S01E99.1080p.WEB-DL.mkv"], accepted: false },
  { files: ["Severance.S01E01E02.1080p.WEB-DL.mkv"], accepted: false },
  {
    files: ["Severance.S01E01.1080p.WEB-DL.mkv", "Severance.S01E02.1080p.WEB-DL.mkv"],
    accepted: false,
  },
  { files: ["Severance.S01E01.1080p.WEB-DL.mkv"], accepted: true },
])(
  "Full adoption imports only its reviewed single episode: $files",
  async ({ files, accepted }) => {
    const db = dbCtx.handle.db;
    const { episodeId } = await dualEpisode();
    const episode = await db
      .selectFrom("episodes")
      .selectAll()
      .where("identity_id", "=", episodeId)
      .executeTakeFirstOrThrow();
    const otherId = await new SeriesRepository(db).addEpisode(episode.series_identity_id, {
      seasonNumber: 1,
      episodeNumber: 2,
      title: "Not adopted",
    });
    await db
      .updateTable("episodes")
      .set({ monitored: 0 })
      .where("identity_id", "=", otherId)
      .execute();
    const otherPath = path.join(tmp, "library", "other.mkv");
    await fsp.mkdir(path.dirname(otherPath), { recursive: true });
    await fsp.writeFile(otherPath, "existing operator-owned episode");
    const fileId = randomUUID();
    const now = nowIso();
    await db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: otherPath,
        size_bytes: 31,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: "WEBDL-1080p",
        post_processing_until: null,
      })
      .execute();
    const reps = new EpisodeRepresentationRepository(db);
    const otherRep = await reps.ensureSlot({
      episodeIdentityId: otherId,
      slotKey: "1080p",
      monitored: false,
    });
    await reps.attachFile(otherRep, fileId);
    await new SeriesRepository(db).mapFileToEpisodes(fileId, [otherId]);
    const acquired = await makeOrchestrator().acquireItem(`episode:${episodeId}`, POLICY, {
      representationSlot: "1080p",
    });
    const grabId = acquired.perSlot[0]!.result.grabId!;
    await db
      .updateTable("seed_contracts")
      .set({ source: "migration-adoption" })
      .where("grab_id", "=", grabId)
      .execute();
    await completeDownload(grabId, files[0]!);
    const grab = await db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    for (const file of files.slice(1))
      await fsp.writeFile(path.join(path.dirname(grab.output_path!), file), "other episode bytes");
    if (files.length > 1)
      await db
        .updateTable("grabs")
        .set({ output_path: path.dirname(grab.output_path!) })
        .where("id", "=", grabId)
        .execute();
    // No Partial callback is installed: these are Normal/Full orchestrator semantics.
    const result = await makeOrchestrator().importCompleted(grabId);
    expect(result.status === "imported").toBe(accepted);
    if (!accepted) {
      expect(result.reason).toMatch(/adopted.*(reviewed|packs)/);
      expect(await db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
    }
    expect(await fsp.readFile(otherPath, "utf8")).toBe("existing operator-owned episode");
    expect(
      (
        await db
          .selectFrom("episodes")
          .select("monitored")
          .where("identity_id", "=", otherId)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    expect(
      (
        await db
          .selectFrom("episode_representations")
          .select("monitored")
          .where("id", "=", otherRep)
          .executeTakeFirstOrThrow()
      ).monitored
    ).toBe(0);
    expect(await reps.liveFiles(otherRep)).toMatchObject([{ id: fileId }]);
    expect((await fsp.stat(grab.output_path!)).isFile()).toBe(true);
  }
);
