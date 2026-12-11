import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { capabilityTable } from "@mediarr/download-clients";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SeriesRepository, EpisodeRepresentationRepository } from "@mediarr/domain";
import type { IndexerClient, RawRelease } from "@mediarr/indexers";
import type { DownloadClientAdapter, ClientJob } from "@mediarr/download-clients";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * V3-C3 (requirement 8) — RSS and Hunt PRESERVE the representation through acquisition. Both are
 * driven for an HD-present / UHD-missing episode on ONE identity; each must (a) DISCOVER that the UHD
 * representation is wanted even though HD exists (Hunt's representation-aware target discovery / RSS's
 * match) and (b) tag the grab with the UHD representation so the import fills only UHD. The HD file is
 * never touched.
 */

class ScriptedIndexer implements IndexerClient {
  releases: RawRelease[] = [];
  async fetchCapabilities() {
    return {
      search: { available: true, params: ["q"] },
      tvSearch: { available: true, params: ["q", "season", "ep"] },
      movieSearch: { available: true, params: ["q"] },
      musicSearch: { available: false, params: [] as string[] },
      bookSearch: { available: false, params: [] as string[] },
      categories: [5000],
    };
  }
  async search(): Promise<RawRelease[]> {
    return this.releases;
  }
}
class FakeDownloadAdapter implements DownloadClientAdapter {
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
  async add(
    _cap: unknown,
    _config: unknown,
    input: { releaseTitle?: string }
  ): Promise<{ externalId: string }> {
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
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  ms = 10000
): Promise<T | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v as T;
    await sleep(40);
  }
  return null;
}

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
const indexer = new ScriptedIndexer();
const fakeClient = new FakeDownloadAdapter();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rsshunt-e2e-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 20,
    dataDir: tmp,
    testIndexerClient: indexer,
    testDownloadAdapter: fakeClient,
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const indexerRow: IndexersTable = {
    id: randomUUID(),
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
  await dbCtx.handle.db.insertInto("indexers").values(indexerRow).execute();
  await dbCtx.handle.db
    .insertInto("download_clients")
    .values({
      id: "fake1",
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
      settings: JSON.stringify({
        pathMappings: [
          { remotePrefix: path.join(tmp, "downloads"), localPrefix: path.join(tmp, "downloads") },
        ],
      }),
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** seed a monitored episode with the built-in HD+UHD profile: HD FILLED, UHD monitored+missing */
async function seedHdFilledUhdMissing(
  title: string
): Promise<{ seriesId: string; episodeId: string; hdPath: string }> {
  const db = dbCtx.handle.db;
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title, year: 2022 });
  await series.addSeason(seriesId, 1);
  const episodeId = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "One",
    airDate: "2022-01-01",
  });
  // bind the built-in HD+UHD profile + monitor BOTH slots (a persona would do this over HTTP)
  const { activateSeriesRepresentation } = await import("./services/compatRepresentation.js");
  await activateSeriesRepresentation(db, seriesId, { slotKey: "1080p", label: "HD" });
  await activateSeriesRepresentation(db, seriesId, { slotKey: "2160p", label: "UHD" });
  const reps = new EpisodeRepresentationRepository(db);
  const hdRepId = await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "1080p",
    monitored: true,
  });
  await reps.ensureSlot({ episodeIdentityId: episodeId, slotKey: "2160p", monitored: true }); // UHD monitored, unfilled
  const hdDir = path.join(tmp, `${title}-hd`);
  mkdirSync(hdDir, { recursive: true });
  const hdPath = path.join(hdDir, "s01e01.mkv");
  writeFileSync(hdPath, Buffer.from("HD-master-PRECIOUS"));
  const assetId = randomUUID();
  await db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: hdPath,
      size_bytes: 18,
      mtime: null,
      media_info: null,
      discovered_at: nowIso(),
      verified_at: null,
      missing_since: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await db
    .insertInto("episode_file_mappings")
    .values({ episode_identity_id: episodeId, file_asset_id: assetId })
    .execute();
  await reps.attachFile(hdRepId, assetId);
  return { seriesId, episodeId, hdPath };
}

const uhdEpisodeRelease = (title: string): RawRelease => ({
  indexerId: "x",
  indexerName: "FakeIdx",
  title,
  guid: randomUUID(),
  downloadUrl: null,
  magnetUrl: `magnet:?xt=urn:btih:${randomUUID().replace(/-/g, "")}`,
  infohash: randomUUID().replace(/-/g, "").slice(0, 40),
  sizeBytes: 8 * 1024 ** 3,
  publishDate: new Date(Date.now() - 3600_000).toISOString(),
  seeders: 40,
  leechers: 2,
  categories: [5000],
  flags: [],
  protocol: "torrent",
});

describe("RSS + Hunt preserve the representation through acquisition (HD present, UHD wanted)", () => {
  it("HUNT discovers the UHD-missing episode (HD present) and grabs it tagged UHD — HD untouched", async () => {
    const db = dbCtx.handle.db;
    const { seriesId, episodeId, hdPath } = await seedHdFilledUhdMissing("HuntShow");
    // a missing-search campaign (what the runtime iterates each hunt.tick)
    await db
      .insertInto("campaigns")
      .values({
        id: randomUUID(),
        name: "missing",
        type: "missing",
        domain: null,
        state: "active",
        batch_size: 50,
        cooldown_hours: 0,
        max_queue_depth: 100,
        cursor: null,
        last_serviced_at: null,
        items_searched: 0,
        items_found: 0,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    indexer.releases = [uhdEpisodeRelease("HuntShow.S01E01.2160p.WEB-DL.x265-GRP")];

    await runtime.engine.enqueue("hunt.tick", {}, {});
    // Hunt found the representation-wanted item and dispatched a grab for the episode
    const grab = await waitFor(async () =>
      db
        .selectFrom("grabs")
        .selectAll()
        .where("resource_ref", "=", `episode:${episodeId}`)
        .where("external_client_job_id", "is not", null)
        .executeTakeFirst()
    );
    expect(grab, "Hunt discovered UHD-missing (despite HD present) and grabbed").toBeTruthy();
    expect(grab!.release_title).toContain("2160p");
    expect(
      grab!.representation_slot,
      "grab durably tagged with the UHD representation"
    ).toBeTruthy();
    // HD file untouched, still mapped
    const hdAsset = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("path", "=", hdPath)
      .executeTakeFirstOrThrow();
    expect(hdAsset.missing_since).toBeNull();
    expect(seriesId).toBeTruthy();
  }, 30000);

  it("RSS matches a 2160p feed item to the UHD-missing episode and grabs it tagged UHD — HD untouched", async () => {
    const db = dbCtx.handle.db;
    const { episodeId, hdPath } = await seedHdFilledUhdMissing("RssShow");
    indexer.releases = [uhdEpisodeRelease("RssShow.S01E01.2160p.WEB-DL.x265-GRP")];

    await runtime.engine.enqueue("rss.sync", {}, {});
    const grab = await waitFor(async () =>
      db
        .selectFrom("grabs")
        .selectAll()
        .where("resource_ref", "=", `episode:${episodeId}`)
        .executeTakeFirst()
    );
    expect(grab, "RSS matched the 2160p feed item to the UHD-missing episode").toBeTruthy();
    expect(grab!.release_title).toContain("2160p");
    // RSS ESTABLISHED + preserved the representation on the grab (not left null / re-derived later)
    expect(
      grab!.representation_slot,
      "RSS grab durably tagged with the UHD representation"
    ).toBeTruthy();
    const hdAsset = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("path", "=", hdPath)
      .executeTakeFirstOrThrow();
    expect(hdAsset.missing_since).toBeNull();
  }, 30000);
});
