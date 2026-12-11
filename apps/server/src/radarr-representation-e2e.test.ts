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
import { MovieRepository, MovieRepresentationRepository } from "@mediarr/domain";
import type { IndexerClient, RawRelease } from "@mediarr/indexers";
import type { DownloadClientAdapter, ClientJob } from "@mediarr/download-clients";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { numericIdFor } from "./services/compat.js";
import { activateMovieRepresentation } from "./services/compatRepresentation.js";

/**
 * V3-C3 — the REAL continuous Radarr-4K production-path E2E (the movie equivalent of the Sonarr one).
 * HTTP /compat/radarr-4k MoviesSearch → guarded CommandService → typed MediaTarget(UHD) → acquire.search
 * → REAL SearchPlanner/DecisionEngine → fake indexer → fake download client → durable grab → poller →
 * Media Truth → File Operation Journal → UHD movie-representation mapping. An HD representation already
 * exists on the SAME identity. Final: UHD acquired; HD byte-for-byte unchanged; ONE movie identity;
 * HTTP UHD delete removes only UHD, HD survives byte-for-byte and mapping-wise.
 */

class ScriptedIndexer implements IndexerClient {
  releases: RawRelease[] = [];
  async fetchCapabilities() {
    return {
      search: { available: true, params: ["q"] },
      tvSearch: { available: true, params: ["q", "season", "ep"] },
      movieSearch: { available: true, params: ["q", "imdbid", "tmdbid"] },
      musicSearch: { available: false, params: [] as string[] },
      bookSearch: { available: false, params: [] as string[] },
      categories: [2000],
    };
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

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 12000): Promise<T | null> {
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
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-radarr-e2e-"));
  mkdirSync(path.join(tmp, "downloads"), { recursive: true });
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 20, dataDir: tmp, testIndexerClient: indexer, testDownloadAdapter: fakeClient });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start();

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
  hdKey = await issue(["compat:radarr"]);
  uhdKey = await issue(["compat:radarr-4k"]);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Radarr-4K continuous production-path E2E (real acquire + HD preserved)", () => {
  it("HTTP UHD search → journal import fills UHD only; HD byte-for-byte untouched; UHD delete removes only UHD", async () => {
    const db = dbCtx.handle.db;
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Dune", year: 2021, status: "released" });
    const compatId = await numericIdFor(db, `movie:${movieId}`);
    await activateMovieRepresentation(db, movieId, { slotKey: "1080p", label: "HD" });
    await activateMovieRepresentation(db, movieId, { slotKey: "2160p", label: "UHD" });

    // seed HD FILLED (resolution-less basename → durable slot, not filename)
    const edition = await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movieId).where("is_default", "=", 1).executeTakeFirstOrThrow();
    const reps = new MovieRepresentationRepository(db);
    const hdRepId = await reps.ensureSlot({ editionId: edition.id, slotKey: "1080p", monitored: true });
    const hdDir = path.join(tmp, "movies-hd", "Dune (2021)");
    mkdirSync(hdDir, { recursive: true });
    const hdPath = path.join(hdDir, "feature.mkv");
    writeFileSync(hdPath, Buffer.from("the-HD-master-bytes-PRECIOUS-do-not-touch"));
    const hdAssetId = randomUUID();
    await db.insertInto("file_assets").values({ id: hdAssetId, path: hdPath, size_bytes: 41, mtime: null, media_info: null, discovered_at: nowIso(), verified_at: null, missing_since: null, created_at: nowIso(), updated_at: nowIso(), device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
    await reps.attachFile(hdRepId, hdAssetId);
    const hdHashBefore = sha(hdPath);

    // fake indexer offers a 2160p movie release
    indexer.releases = [{
      indexerId: fakeIndexerId, indexerName: "FakeIdx", title: "Dune.2021.2160p.WEB-DL.x265-GRP",
      guid: randomUUID(), downloadUrl: null, magnetUrl: `magnet:?xt=urn:btih:${randomUUID().replace(/-/g, "")}`,
      infohash: randomUUID().replace(/-/g, "").slice(0, 40), sizeBytes: 20 * 1024 ** 3,
      publishDate: new Date(Date.now() - 3600_000).toISOString(), seeders: 60, leechers: 3, categories: [2000], flags: [],
    }];

    // REAL production path: HTTP /compat/radarr-4k MoviesSearch command
    const cmd = await app.inject({ method: "POST", url: "/compat/radarr-4k/api/v3/command", headers: { "x-api-key": uhdKey }, payload: { name: "MoviesSearch", movieIds: [compatId] } });
    expect(cmd.statusCode).toBe(201);

    const grab = await waitFor(async () => db.selectFrom("grabs").selectAll().where("external_client_job_id", "is not", null).orderBy("grabbed_at", "desc").executeTakeFirst());
    expect(grab, "a grab was dispatched to the fake client").toBeTruthy();
    expect(grab!.release_title).toContain("2160p");
    expect(grab!.representation_slot).toBeTruthy(); // durably tagged with the UHD representation (resolved to slot_key at import)

    // the external client finishes: a single 2160p movie file
    const dlFile = path.join(tmp, "downloads", `${grab!.id}.mkv`);
    await fsp.writeFile(dlFile, Buffer.from("the-UHD-downloaded-movie-bytes"));
    fakeClient.complete(grab!.external_client_job_id!, dlFile);
    await runtime.engine.enqueue("downloads.poll", {}, {});

    const uhdFilled = await waitFor(async () => {
      const uhdRep = await db.selectFrom("movie_representations").innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id").select("movie_representations.id as id").where("movie_editions.movie_identity_id", "=", movieId).where("movie_representations.slot_key", "=", "2160p").executeTakeFirst();
      if (!uhdRep) return null;
      return db.selectFrom("movie_representation_files").innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id").select(["file_assets.path"]).where("movie_representation_files.representation_id", "=", uhdRep.id).where("file_assets.missing_since", "is", null).executeTakeFirst();
    }, 15000);
    expect(uhdFilled, "UHD representation filled via the real journaled import").toBeTruthy();
    const uhdPath = uhdFilled!.path;
    expect(uhdPath).not.toBe(hdPath);
    expect(existsSync(uhdPath)).toBe(true);

    // HD byte-for-byte untouched; ONE identity
    expect(sha(hdPath)).toBe(hdHashBefore);
    expect((await db.selectFrom("file_assets").selectAll().where("path", "=", hdPath).executeTakeFirstOrThrow()).missing_since).toBeNull();
    expect((await db.selectFrom("movies").select("identity_id").where("identity_id", "=", movieId).execute()).length).toBe(1);
    expect((await app.inject({ method: "GET", url: `/compat/radarr/api/v3/movie/${compatId}`, headers: { "x-api-key": hdKey } })).json().hasFile).toBe(true);
    expect((await app.inject({ method: "GET", url: `/compat/radarr-4k/api/v3/movie/${compatId}`, headers: { "x-api-key": uhdKey } })).json().hasFile).toBe(true);

    // HTTP UHD delete removes ONLY UHD; HD survives byte-for-byte
    const del = await app.inject({ method: "DELETE", url: `/compat/radarr-4k/api/v3/movie/${compatId}?deleteFiles=true`, headers: { "x-api-key": uhdKey } });
    expect(del.statusCode).toBe(200);
    expect(existsSync(uhdPath)).toBe(false);
    expect(existsSync(hdPath)).toBe(true);
    expect(sha(hdPath)).toBe(hdHashBefore);
    const slots = await db.selectFrom("movie_representations").innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id").select("movie_representations.slot_key as k").where("movie_editions.movie_identity_id", "=", movieId).execute();
    expect(slots.map((s) => s.k).sort()).toEqual(["1080p"]);
  }, 40000);
});
