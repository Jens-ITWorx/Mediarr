import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository, MovieRepresentationRepository, EpisodeRepresentationRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { numericIdFor } from "./services/compat.js";
import { activateMovieRepresentation, activateSeriesRepresentation } from "./services/compatRepresentation.js";

/**
 * V3-C3 — the destructive-operation acceptance proof, through the REAL production path
 * (HTTP compat ingress → persona resolution → guarded CommandService → representation-scoped recycle).
 * For BOTH Radarr and Sonarr it proves the directive's central invariant: deleting one representation
 * (UHD) leaves the OTHER representation (HD) BYTE-FOR-BYTE untouched. Hardening beyond the existing
 * existence checks:
 *   - byte-for-byte: the HD file's sha256 is identical before and after the UHD delete;
 *   - durable slot, not filename: both files share a resolution-LESS basename in separate roots, so the
 *     delete can only pick the right file via the durably-stored slot_key (never by parsing the name);
 *   - Safe Mode: a destructive representation delete degrades to plan-only — NOTHING is recycled.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const keys: Record<string, string> = {};

const sha = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");
async function issueToken(scopes: string[]): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: `t-${randomUUID()}`, scopes } });
  return res.json().token as string;
}
async function setMode(mode: string): Promise<void> {
  const existing = await dbCtx.handle.db.selectFrom("app_settings").select("key").where("key", "=", "runtime.mode").executeTakeFirst();
  if (existing) await dbCtx.handle.db.updateTable("app_settings").set({ value: mode, updated_at: nowIso() }).where("key", "=", "runtime.mode").execute();
  else await dbCtx.handle.db.insertInto("app_settings").values({ key: "runtime.mode", value: mode, updated_at: nowIso() }).execute();
}

/** seed a movie with BOTH representation slots filled, using resolution-LESS filenames in separate roots */
async function seedMovie(): Promise<{ movieId: string; compatId: number; hdPath: string; uhdPath: string }> {
  const movies = new MovieRepository(dbCtx.handle.db);
  const movieId = await movies.create({ title: `Movie-${randomUUID().slice(0, 6)}`, year: 2021 });
  const compatId = await numericIdFor(dbCtx.handle.db, `movie:${movieId}`);
  await activateMovieRepresentation(dbCtx.handle.db, movieId, { slotKey: "1080p", label: "HD" });
  await activateMovieRepresentation(dbCtx.handle.db, movieId, { slotKey: "2160p", label: "UHD" });
  const edition = await dbCtx.handle.db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movieId).where("is_default", "=", 1).executeTakeFirstOrThrow();
  const reps = new MovieRepresentationRepository(dbCtx.handle.db);
  const seedDir = randomUUID().slice(0, 8);
  const mk = async (slotKey: string, root: string, bytes: string): Promise<string> => {
    const repId = await reps.ensureSlot({ editionId: edition.id, slotKey, monitored: true });
    const dir = path.join(tmp, seedDir, root);
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, "feature.mkv"); // NO resolution in the name — same basename in both roots
    writeFileSync(filePath, Buffer.from(bytes));
    const assetId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db.insertInto("file_assets").values({ id: assetId, path: filePath, size_bytes: bytes.length, mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
    await reps.attachFile(repId, assetId);
    return filePath;
  };
  const hdPath = await mk("1080p", "movies-hd", "the-hd-master-bytes-PRECIOUS");
  const uhdPath = await mk("2160p", "movies-4k", "the-uhd-master-bytes");
  return { movieId, compatId, hdPath, uhdPath };
}

/** seed a series episode with BOTH representation slots filled, resolution-less basenames in separate roots */
async function seedSeries(): Promise<{ seriesId: string; compatId: number; hdPath: string; uhdPath: string }> {
  const series = new SeriesRepository(dbCtx.handle.db);
  const seriesId = await series.create({ title: `Show-${randomUUID().slice(0, 6)}`, year: 2022 });
  await series.addSeason(seriesId, 1);
  const episodeId = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Pilot" });
  const compatId = await numericIdFor(dbCtx.handle.db, `series:${seriesId}`);
  await activateSeriesRepresentation(dbCtx.handle.db, seriesId, { slotKey: "1080p", label: "HD" });
  await activateSeriesRepresentation(dbCtx.handle.db, seriesId, { slotKey: "2160p", label: "UHD" });
  const reps = new EpisodeRepresentationRepository(dbCtx.handle.db);
  const seedDir = randomUUID().slice(0, 8);
  const mk = async (slotKey: string, root: string, bytes: string): Promise<string> => {
    const repId = await reps.ensureSlot({ episodeIdentityId: episodeId, slotKey, monitored: true });
    const dir = path.join(tmp, seedDir, root);
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, "s01e01.mkv"); // NO resolution in the name
    writeFileSync(filePath, Buffer.from(bytes));
    const assetId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db.insertInto("file_assets").values({ id: assetId, path: filePath, size_bytes: bytes.length, mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
    await dbCtx.handle.db.insertInto("episode_file_mappings").values({ episode_identity_id: episodeId, file_asset_id: assetId }).execute();
    await reps.attachFile(repId, assetId);
    return filePath;
  };
  const hdPath = await mk("1080p", "tv-hd", "episode-hd-master-PRECIOUS");
  const uhdPath = await mk("2160p", "tv-4k", "episode-uhd-master");
  return { seriesId, compatId, hdPath, uhdPath };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-repdel-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  keys.radarr = await issueToken(["compat:radarr"]);
  keys.radarr4k = await issueToken(["compat:radarr-4k"]);
  keys.sonarr = await issueToken(["compat:sonarr"]);
  keys.sonarr4k = await issueToken(["compat:sonarr-4k"]);
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Radarr: representation-scoped delete preserves the other representation byte-for-byte", () => {
  it("DELETE via the 4K persona recycles ONLY the UHD file; the HD file is byte-for-byte identical", async () => {
    await setMode("normal");
    const { movieId, compatId, hdPath, uhdPath } = await seedMovie();
    const hdHashBefore = sha(hdPath);

    const res = await app.inject({ method: "DELETE", url: `/compat/radarr-4k/api/v3/movie/${compatId}?deleteFiles=true`, headers: { "x-api-key": keys.radarr4k } });
    expect(res.statusCode).toBe(200);

    // UHD gone from its root and recorded in the recycle bin; HD byte-for-byte unchanged
    expect(existsSync(uhdPath)).toBe(false);
    expect(existsSync(hdPath)).toBe(true);
    expect(sha(hdPath)).toBe(hdHashBefore);
    const recycled = await dbCtx.handle.db.selectFrom("recycle_items").selectAll().where("original_path", "=", uhdPath).execute();
    expect(recycled.length).toBe(1);
    expect(
      await dbCtx.handle.db
        .selectFrom("deletion_tombstones")
        .select(["resource_ref", "identity_id", "reason", "blocks_reacquire"])
        .where("resource_ref", "=", `movie:${movieId}#representation=2160p`)
        .where("cleared_at", "is", null)
        .executeTakeFirst()
    ).toMatchObject({ resource_ref: `movie:${movieId}#representation=2160p`, identity_id: movieId, reason: "operator_deleted", blocks_reacquire: 1 });

    // durable identity survived: the HD representation + its file mapping are intact; UHD rep is gone
    const slots = await dbCtx.handle.db.selectFrom("movie_representations").innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id").select(["movie_representations.slot_key as k"]).where("movie_editions.movie_identity_id", "=", movieId).execute();
    expect(slots.map((s) => s.k).sort()).toEqual(["1080p"]);
    // persona reporting: HD fulfilled, UHD missing; movie identity preserved
    const hdHasFile = (await app.inject({ method: "GET", url: `/compat/radarr/api/v3/movie/${compatId}`, headers: { "x-api-key": keys.radarr } })).json().hasFile;
    const uhdHasFile = (await app.inject({ method: "GET", url: `/compat/radarr-4k/api/v3/movie/${compatId}`, headers: { "x-api-key": keys.radarr4k } })).json().hasFile;
    expect(hdHasFile).toBe(true);
    expect(uhdHasFile).toBe(false);
  });

  it("Safe Mode: the destructive representation delete is plan-only — NOTHING is recycled", async () => {
    await setMode("safe");
    const { compatId, hdPath, uhdPath } = await seedMovie();
    const hdHashBefore = sha(hdPath);
    const uhdHashBefore = sha(uhdPath);

    const res = await app.inject({ method: "DELETE", url: `/compat/radarr-4k/api/v3/movie/${compatId}?deleteFiles=true`, headers: { "x-api-key": keys.radarr4k } });
    expect(res.statusCode).toBe(200);
    // BOTH files remain, byte-for-byte — Safe Mode refused the destructive step
    expect(existsSync(hdPath)).toBe(true);
    expect(existsSync(uhdPath)).toBe(true);
    expect(sha(hdPath)).toBe(hdHashBefore);
    expect(sha(uhdPath)).toBe(uhdHashBefore);
    await setMode("normal");
  });
});

describe("Sonarr: representation-scoped delete preserves the other representation byte-for-byte", () => {
  it("DELETE via the 4K persona recycles ONLY the UHD file; the HD file is byte-for-byte identical", async () => {
    await setMode("normal");
    const { seriesId, compatId, hdPath, uhdPath } = await seedSeries();
    const hdHashBefore = sha(hdPath);

    const res = await app.inject({ method: "DELETE", url: `/compat/sonarr-4k/api/v3/series/${compatId}?deleteFiles=true`, headers: { "x-api-key": keys.sonarr4k } });
    expect(res.statusCode).toBe(200);

    expect(existsSync(uhdPath)).toBe(false);
    expect(existsSync(hdPath)).toBe(true);
    expect(sha(hdPath)).toBe(hdHashBefore);
    const recycled = await dbCtx.handle.db.selectFrom("recycle_items").selectAll().where("original_path", "=", uhdPath).execute();
    expect(recycled.length).toBe(1);
    expect(
      await dbCtx.handle.db
        .selectFrom("deletion_tombstones")
        .select(["resource_ref", "identity_id", "reason", "blocks_reacquire"])
        .where("resource_ref", "=", `series:${seriesId}#representation=2160p`)
        .where("cleared_at", "is", null)
        .executeTakeFirst()
    ).toMatchObject({ resource_ref: `series:${seriesId}#representation=2160p`, identity_id: seriesId, reason: "operator_deleted", blocks_reacquire: 1 });
    // series survives; HD episode-file mapping intact (the HD file_asset is not marked missing)
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").where("identity_id", "=", seriesId).executeTakeFirst()).toBeTruthy();
    const hdAsset = await dbCtx.handle.db.selectFrom("file_assets").selectAll().where("path", "=", hdPath).executeTakeFirstOrThrow();
    expect(hdAsset.missing_since).toBeNull();
  });

  it("Safe Mode: the destructive series representation delete is plan-only — NOTHING is recycled", async () => {
    await setMode("safe");
    const { compatId, hdPath, uhdPath } = await seedSeries();
    const hdHashBefore = sha(hdPath);
    const uhdHashBefore = sha(uhdPath);
    const res = await app.inject({ method: "DELETE", url: `/compat/sonarr-4k/api/v3/series/${compatId}?deleteFiles=true`, headers: { "x-api-key": keys.sonarr4k } });
    expect(res.statusCode).toBe(200);
    expect(existsSync(hdPath)).toBe(true);
    expect(existsSync(uhdPath)).toBe(true);
    expect(sha(hdPath)).toBe(hdHashBefore);
    expect(sha(uhdPath)).toBe(uhdHashBefore);
    await setMode("normal");
  });
});
