import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
 * V3-C3 — the REAL continuous Sonarr-4K production-path E2E. No manual slot-fill after acquisition
 * begins: an authenticated /compat/sonarr-4k SeasonSearch flows through the guarded CommandService →
 * a typed MediaTarget(UHD) → the acquire.search job → the REAL SearchPlanner/DecisionEngine → a fake
 * indexer → a fake download client → a durable grab/intent → the DownloadPoller → Media Truth → the
 * File Operation Journal → the UHD episode-representation mapping. An HD representation already exists
 * on the SAME identity. Final assertions: UHD acquired into its slot; the HD file is byte-for-byte
 * unchanged; the HD mapping is unchanged; the Series/Episode is ONE identity; and the HTTP UHD delete
 * removes only UHD.
 */

/** a scripted indexer whose release list the test controls; advertises tv search so the planner queries it */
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

/** a fake download client: add() records a job; complete() marks it done with a real content path */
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

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T | null> {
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
let hdKey: string;
let uhdKey: string;
const indexer = new ScriptedIndexer();
const fakeIndexerId = randomUUID();
const fakeClient = new FakeDownloadAdapter();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sonarr-e2e-"));
  mkdirSync(path.join(tmp, "downloads"), { recursive: true });
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 20, dataDir: tmp, testIndexerClient: indexer, testDownloadAdapter: fakeClient });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start(); // seeds the built-in "Servarr HD+UHD" profile + roots

  // one enabled fake indexer + one enabled fake download client
  const indexerRow: IndexersTable = {
    id: fakeIndexerId, name: "FakeIdx", protocol: "torznab", enabled: 1, priority: 0, url: "http://fake.invalid/api",
    api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null,
    query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: 1.5, seed_time_minutes: 60,
    pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso(),
  };
  await dbCtx.handle.db.insertInto("indexers").values(indexerRow).execute();
  await dbCtx.handle.db.insertInto("download_clients").values({ id: "fake1", name: "fake", kind: "fake", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: JSON.stringify({ pathMappings: [{ remotePrefix: path.join(tmp, "downloads"), localPrefix: path.join(tmp, "downloads") }] }), created_at: nowIso(), updated_at: nowIso() }).execute();

  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const issue = async (scopes: string[]) => (await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: `t-${randomUUID()}`, scopes } })).json().token as string;
  hdKey = await issue(["compat:sonarr"]);
  uhdKey = await issue(["compat:sonarr-4k"]);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Sonarr-4K continuous production-path E2E (real acquire + HD preserved)", () => {
  it("HTTP UHD search → journal import fills UHD only; HD byte-for-byte untouched; UHD delete removes only UHD", async () => {
    const db = dbCtx.handle.db;
    // ---- fixture (allowed: created directly BEFORE acquisition) ----
    const series = new SeriesRepository(db);
    const seriesId = await series.create({ title: "Severance", year: 2022 });
    await series.addSeason(seriesId, 1);
    const episodeId = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Good News" });
    const seriesCompatId = await numericIdFor(db, `series:${seriesId}`);
    await activateSeriesRepresentation(db, seriesId, { slotKey: "1080p", label: "HD" });
    await activateSeriesRepresentation(db, seriesId, { slotKey: "2160p", label: "UHD" });

    // seed the HD representation FILLED with a resolution-less basename (durable slot, not filename)
    const reps = new EpisodeRepresentationRepository(db);
    const hdRepId = await reps.ensureSlot({ episodeIdentityId: episodeId, slotKey: "1080p", monitored: true });
    const hdDir = path.join(tmp, "tv-hd", "Severance");
    mkdirSync(hdDir, { recursive: true });
    const hdPath = path.join(hdDir, "s01e01.mkv");
    writeFileSync(hdPath, Buffer.from("the-HD-master-bytes-PRECIOUS-do-not-touch"));
    const hdAssetId = randomUUID();
    await db.insertInto("file_assets").values({ id: hdAssetId, path: hdPath, size_bytes: 41, mtime: null, media_info: null, discovered_at: nowIso(), verified_at: null, missing_since: null, created_at: nowIso(), updated_at: nowIso(), device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: episodeId, file_asset_id: hdAssetId }).execute();
    await reps.attachFile(hdRepId, hdAssetId);
    const hdHashBefore = sha(hdPath);

    // ---- the fake indexer offers a 2160p SEASON PACK (Sonarr searches season-scoped) ----
    indexer.releases = [{
      indexerId: fakeIndexerId, indexerName: "FakeIdx", title: "Severance.S01.2160p.WEB-DL.x265-GRP",
      guid: randomUUID(), downloadUrl: null, magnetUrl: `magnet:?xt=urn:btih:${randomUUID().replace(/-/g, "")}`,
      infohash: randomUUID().replace(/-/g, "").slice(0, 40), sizeBytes: 8 * 1024 ** 3,
      publishDate: new Date(Date.now() - 3600_000).toISOString(), seeders: 40, leechers: 2, categories: [5000], flags: [],
    }];

    // ---- REAL production path: HTTP /compat/sonarr-4k SeasonSearch ----
    const cmd = await app.inject({ method: "POST", url: "/compat/sonarr-4k/api/v3/command", headers: { "x-api-key": uhdKey }, payload: { name: "SeasonSearch", seriesId: seriesCompatId, seasonNumber: 1 } });
    expect(cmd.statusCode).toBe(201);

    // the acquire.search job runs → search → decision → grab → dispatch to the fake client
    const grab = await waitFor(async () => db.selectFrom("grabs").selectAll().where("external_client_job_id", "is not", null).orderBy("grabbed_at", "desc").executeTakeFirst());
    expect(grab, "a grab was dispatched to the fake client").toBeTruthy();
    expect(grab!.release_title).toContain("2160p");
    expect(grab!.representation_slot).toBe("uhd"); // current client routing tag
    expect(grab!.representation_slot_key).toBe("2160p"); // durable canonical representation key
    // Season acquisition addresses several episode rows, so its durable identity is the key.
    expect(grab!.resource_ref).toBe(`season:${seriesId}:1`);
    expect(grab!.representation_slot_id).toBeNull();

    // ---- the external client finishes: a season-pack DIRECTORY with the episode file ----
    const dlDir = path.join(tmp, "downloads", grab!.id, "Severance.S01.2160p.WEB-DL.x265-GRP");
    mkdirSync(dlDir, { recursive: true });
    await fsp.writeFile(path.join(dlDir, "Severance.S01E01.2160p.WEB-DL.x265-GRP.mkv"), Buffer.from("the-UHD-downloaded-bytes"));
    fakeClient.complete(grab!.external_client_job_id!, dlDir);
    await runtime.engine.enqueue("downloads.poll", {}, {}); // trigger the poller now (prod runs it on a timer)

    // ---- wait for the UHD representation to be filled through the journal ----
    const uhdFilled = await waitFor(async () => {
      const uhdRep = await db.selectFrom("episode_representations").select("id").where("episode_identity_id", "=", episodeId).where("slot_key", "=", "2160p").executeTakeFirst();
      if (!uhdRep) return null;
      return db.selectFrom("episode_representation_files").innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id").select(["file_assets.path"]).where("episode_representation_files.representation_id", "=", uhdRep.id).where("file_assets.missing_since", "is", null).executeTakeFirst();
    }, 12000);
    expect(uhdFilled, "UHD representation filled via the real journaled import").toBeTruthy();
    const uhdPath = uhdFilled!.path;
    expect(uhdPath).not.toBe(hdPath);
    expect(existsSync(uhdPath)).toBe(true);

    // ---- HD is byte-for-byte untouched, its mapping intact; ONE identity ----
    expect(sha(hdPath)).toBe(hdHashBefore);
    const hdAsset = await db.selectFrom("file_assets").selectAll().where("path", "=", hdPath).executeTakeFirstOrThrow();
    expect(hdAsset.missing_since).toBeNull();
    expect(await db.selectFrom("episode_file_mappings").selectAll().where("file_asset_id", "=", hdAssetId).executeTakeFirst()).toBeTruthy();
    const seriesRows = await db.selectFrom("series").select("identity_id").where("identity_id", "=", seriesId).execute();
    expect(seriesRows.length).toBe(1); // still ONE canonical series identity

    // both personas now report the episode fulfilled in their own slot
    const hdEps = (await app.inject({ method: "GET", url: `/compat/sonarr/api/v3/episode?seriesId=${seriesCompatId}`, headers: { "x-api-key": hdKey } })).json() as { hasFile: boolean }[];
    const uhdEps = (await app.inject({ method: "GET", url: `/compat/sonarr-4k/api/v3/episode?seriesId=${seriesCompatId}`, headers: { "x-api-key": uhdKey } })).json() as { hasFile: boolean }[];
    expect(hdEps[0]?.hasFile).toBe(true);
    expect(uhdEps[0]?.hasFile).toBe(true);

    // ---- HTTP UHD delete removes ONLY UHD; HD byte-for-byte preserved ----
    const del = await app.inject({ method: "DELETE", url: `/compat/sonarr-4k/api/v3/series/${seriesCompatId}?deleteFiles=true`, headers: { "x-api-key": uhdKey } });
    expect(del.statusCode).toBe(200);
    expect(existsSync(uhdPath)).toBe(false); // UHD recycled
    expect(existsSync(hdPath)).toBe(true);
    expect(sha(hdPath)).toBe(hdHashBefore); // HD STILL byte-for-byte identical
    expect((await db.selectFrom("episode_representations").select("slot_key").where("episode_identity_id", "=", episodeId).execute()).map((r) => r.slot_key).sort()).toEqual(["1080p"]);
  }, 30000);
});
