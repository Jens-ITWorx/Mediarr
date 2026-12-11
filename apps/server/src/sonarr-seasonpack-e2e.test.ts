import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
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
import { numericIdFor } from "./services/compat.js";
import { activateSeriesRepresentation } from "./services/compatRepresentation.js";

/**
 * V3-C3 — SeasonSearch + multi-episode representation propagation through the REAL production path.
 *  (6) a UHD SEASON PACK fulfills ONLY the UHD episode slots (E01@UHD + E02@UHD), never HD;
 *  (7) a single multi-episode file (E01-E02) fulfills E01@UHD AND E02@UHD from ONE physical file, no HD.
 * Both drive HTTP /compat/sonarr-4k → typed MediaTarget(UHD) → real search/decision → fake indexer/
 * client → poller → journal import → episode-representation mapping. HD (seeded) stays untouched.
 */

class ScriptedIndexer implements IndexerClient {
  releases: RawRelease[] = [];
  async fetchCapabilities() {
    return { search: { available: true, params: ["q"] }, tvSearch: { available: true, params: ["q", "season", "ep"] }, movieSearch: { available: true, params: ["q"] }, musicSearch: { available: false, params: [] as string[] }, bookSearch: { available: false, params: [] as string[] }, categories: [5000] };
  }
  async search(): Promise<RawRelease[]> {
    return this.releases;
  }
}
class FakeDownloadAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", { supportsPause: true, supportsRemove: true, reportsOutputPath: true, supportsSeedingState: true, supportsAddPaused: true });
  jobs = new Map<string, ClientJob>();
  async testConnection() {
    return { ok: true };
  }
  async add(_cap: unknown, _config: unknown, input: { releaseTitle?: string }): Promise<{ externalId: string }> {
    const externalId = randomUUID();
    this.jobs.set(externalId, { externalId, name: input.releaseTitle ?? "?", state: "downloading", progress: 0.1, sizeBytes: 1000, uploadedBytes: 0, ratio: 0, seedingTimeSeconds: 0, etaSeconds: null, category: null, savePath: null, contentPath: null, seeding: false, errorMessage: null });
    return { externalId };
  }
  async getJobs(): Promise<ClientJob[]> {
    return [...this.jobs.values()];
  }
  complete(externalId: string, contentPath: string): void {
    const job = this.jobs.get(externalId);
    if (job) this.jobs.set(externalId, { ...job, state: "completed", progress: 1, contentPath, seeding: true });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 15000): Promise<T | null> {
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
let cookie: string;
let uhdKey: string;
const indexer = new ScriptedIndexer();
const fakeIndexerId = randomUUID();
const fakeClient = new FakeDownloadAdapter();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-seasonpack-e2e-"));
  mkdirSync(path.join(tmp, "downloads"), { recursive: true });
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 20, dataDir: tmp, testIndexerClient: indexer, testDownloadAdapter: fakeClient });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start();
  const indexerRow: IndexersTable = { id: fakeIndexerId, name: "FakeIdx", protocol: "torznab", enabled: 1, priority: 0, url: "http://fake.invalid/api", api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: 1.5, seed_time_minutes: 60, pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso() };
  await dbCtx.handle.db.insertInto("indexers").values(indexerRow).execute();
  await dbCtx.handle.db.insertInto("download_clients").values({ id: "fake1", name: "fake", kind: "fake", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: JSON.stringify({ pathMappings: [{ remotePrefix: path.join(tmp, "downloads"), localPrefix: path.join(tmp, "downloads") }] }), created_at: nowIso(), updated_at: nowIso() }).execute();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  uhdKey = (await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: `t-${randomUUID()}`, scopes: ["compat:sonarr-4k"] } })).json().token as string;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** seed a 2-episode series with HD+UHD reps and BOTH HD episode slots filled (fixture) */
async function seedTwoEpisodeSeries(title: string): Promise<{ seriesId: string; compatId: number; ep1: string; ep2: string; hdPaths: string[] }> {
  const db = dbCtx.handle.db;
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title, year: 2022 });
  await series.addSeason(seriesId, 1);
  const ep1 = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "One" });
  const ep2 = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2, title: "Two" });
  const compatId = await numericIdFor(db, `series:${seriesId}`);
  await activateSeriesRepresentation(db, seriesId, { slotKey: "1080p", label: "HD" });
  await activateSeriesRepresentation(db, seriesId, { slotKey: "2160p", label: "UHD" });
  const reps = new EpisodeRepresentationRepository(db);
  const hdDir = path.join(tmp, `${title}-hd`);
  mkdirSync(hdDir, { recursive: true });
  const hdPaths: string[] = [];
  for (const [i, epId] of [ep1, ep2].entries()) {
    const hdRepId = await reps.ensureSlot({ episodeIdentityId: epId, slotKey: "1080p", monitored: true });
    const hdPath = path.join(hdDir, `s01e0${i + 1}.mkv`);
    writeFileSync(hdPath, Buffer.from(`HD-master-e0${i + 1}-PRECIOUS`));
    const assetId = randomUUID();
    await db.insertInto("file_assets").values({ id: assetId, path: hdPath, size_bytes: 20, mtime: null, media_info: null, discovered_at: nowIso(), verified_at: null, missing_since: null, created_at: nowIso(), updated_at: nowIso(), device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: epId, file_asset_id: assetId }).execute();
    await reps.attachFile(hdRepId, assetId);
    hdPaths.push(hdPath);
  }
  return { seriesId, compatId, ep1, ep2, hdPaths };
}

/** the live UHD file path for an episode (via its 2160p representation), or null */
async function uhdFileFor(episodeId: string): Promise<string | null> {
  const db = dbCtx.handle.db;
  const rep = await db.selectFrom("episode_representations").select("id").where("episode_identity_id", "=", episodeId).where("slot_key", "=", "2160p").executeTakeFirst();
  if (!rep) return null;
  const f = await db.selectFrom("episode_representation_files").innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id").select("file_assets.path").where("episode_representation_files.representation_id", "=", rep.id).where("file_assets.missing_since", "is", null).executeTakeFirst();
  return f?.path ?? null;
}
async function hdFileFor(episodeId: string): Promise<string | null> {
  const db = dbCtx.handle.db;
  const rep = await db.selectFrom("episode_representations").select("id").where("episode_identity_id", "=", episodeId).where("slot_key", "=", "1080p").executeTakeFirst();
  if (!rep) return null;
  const f = await db.selectFrom("episode_representation_files").innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id").select("file_assets.path").where("episode_representation_files.representation_id", "=", rep.id).executeTakeFirst();
  return f?.path ?? null;
}

async function runUhdSeasonSearch(compatId: number, packTitle: string, packFiles: string[]): Promise<void> {
  indexer.releases = [{ indexerId: fakeIndexerId, indexerName: "FakeIdx", title: packTitle, guid: randomUUID(), downloadUrl: null, magnetUrl: `magnet:?xt=urn:btih:${randomUUID().replace(/-/g, "")}`, infohash: randomUUID().replace(/-/g, "").slice(0, 40), sizeBytes: 16 * 1024 ** 3, publishDate: new Date(Date.now() - 3600_000).toISOString(), seeders: 50, leechers: 2, categories: [5000], flags: [] }];
  const cmd = await app.inject({ method: "POST", url: "/compat/sonarr-4k/api/v3/command", headers: { "x-api-key": uhdKey }, payload: { name: "SeasonSearch", seriesId: compatId, seasonNumber: 1 } });
  expect(cmd.statusCode).toBe(201);
  // scope to THIS test's own release title (the DB is shared across tests in this suite)
  const grab = await waitFor(async () => dbCtx.handle.db.selectFrom("grabs").selectAll().where("external_client_job_id", "is not", null).where("release_title", "=", packTitle).executeTakeFirst());
  expect(grab, "season-pack grab dispatched").toBeTruthy();
  const dlDir = path.join(tmp, "downloads", grab!.id, packTitle);
  mkdirSync(dlDir, { recursive: true });
  for (const f of packFiles) await fsp.writeFile(path.join(dlDir, f), Buffer.from(`UHD-${f}`));
  fakeClient.complete(grab!.external_client_job_id!, dlDir);
  await runtime.engine.enqueue("downloads.poll", {}, {});
}

describe("Sonarr-4K season-pack + multi-episode representation propagation", () => {
  it("(6) a UHD SEASON PACK fulfills ONLY the UHD episode slots (E01+E02); HD untouched", async () => {
    const { compatId, ep1, ep2, hdPaths } = await seedTwoEpisodeSeries("Alpha");
    await runUhdSeasonSearch(compatId, "Alpha.S01.2160p.WEB-DL.x265-GRP", ["Alpha.S01E01.2160p.mkv", "Alpha.S01E02.2160p.mkv"]);

    const uhd1 = await waitFor(() => uhdFileFor(ep1));
    const uhd2 = await waitFor(() => uhdFileFor(ep2));
    expect(uhd1, "E01 UHD slot filled").toBeTruthy();
    expect(uhd2, "E02 UHD slot filled").toBeTruthy();
    expect(existsSync(uhd1!)).toBe(true);
    expect(existsSync(uhd2!)).toBe(true);
    expect(uhd1).not.toBe(uhd2); // two distinct UHD files
    // HD slots untouched — still their original files, still on disk
    expect(await hdFileFor(ep1)).toBe(hdPaths[0]);
    expect(await hdFileFor(ep2)).toBe(hdPaths[1]);
    expect(existsSync(hdPaths[0]!)).toBe(true);
    expect(existsSync(hdPaths[1]!)).toBe(true);
    // the UHD files are NOT the HD files (no cross-representation fill)
    expect(uhd1).not.toBe(hdPaths[0]);
    expect(uhd2).not.toBe(hdPaths[1]);
  }, 40000);

  it("(7) a single multi-episode file fulfills E01@UHD AND E02@UHD from ONE physical file; no HD", async () => {
    const { compatId, ep1, ep2, hdPaths } = await seedTwoEpisodeSeries("Beta");
    // one physical multi-episode file covering E01-E02
    await runUhdSeasonSearch(compatId, "Beta.S01.2160p.WEB-DL.x265-GRP", ["Beta.S01E01E02.2160p.mkv"]);

    const uhd1 = await waitFor(() => uhdFileFor(ep1));
    const uhd2 = await waitFor(() => uhdFileFor(ep2));
    expect(uhd1, "E01 UHD slot filled from the multi-ep file").toBeTruthy();
    expect(uhd2, "E02 UHD slot filled from the multi-ep file").toBeTruthy();
    expect(uhd1).toBe(uhd2); // SAME physical file fulfills both UHD slots
    expect(existsSync(uhd1!)).toBe(true);
    // HD slots untouched (the multi-ep file did NOT fulfill any HD slot)
    expect(await hdFileFor(ep1)).toBe(hdPaths[0]);
    expect(await hdFileFor(ep2)).toBe(hdPaths[1]);
    expect(uhd1).not.toBe(hdPaths[0]);
  }, 40000);
});
