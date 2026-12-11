import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, MovieRepresentationRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createTag, numericIdFor, setTags } from "./services/compat.js";
import { activateMovieRepresentation } from "./services/compatRepresentation.js";

/**
 * V3-C3 (V4-F3) — Radarr HD/UHD representation semantics. HD and UHD coexist for ONE movie identity;
 * /compat/radarr (HD) and /compat/radarr-4k (UHD) report hasFile for their OWN slot only, and deleting
 * through the UHD persona removes ONLY the UHD file — HD is preserved byte-for-byte.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let hdKey: string;
let uhdKey: string;
let movieId: string;
let movieCompatId: number;

async function issueToken(scopes: string[]): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: `t-${randomUUID()}`, scopes } });
  return res.json().token as string;
}

/** attach a real on-disk file to the movie's representation slot */
async function fillSlot(slotKey: string, label: string): Promise<string> {
  const edition = await dbCtx.handle.db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movieId).where("is_default", "=", 1).executeTakeFirstOrThrow();
  const reps = new MovieRepresentationRepository(dbCtx.handle.db);
  const repId = await reps.ensureSlot({ editionId: edition.id, slotKey, monitored: true });
  const filePath = path.join(tmp, "library", `Movie.${label}.mkv`);
  writeFileSync(filePath, Buffer.from(`bytes-${label}`));
  const assetId = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db.insertInto("file_assets").values({ id: assetId, path: filePath, size_bytes: 10, mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
  await reps.attachFile(repId, assetId);
  return filePath;
}

const movieHasFile = async (persona: "radarr" | "radarr-4k"): Promise<boolean> => {
  const res = await app.inject({ method: "GET", url: `/compat/${persona}/api/v3/movie/${movieCompatId}`, headers: { "x-api-key": persona === "radarr-4k" ? uhdKey : hdKey } });
  return (res.json() as { hasFile?: boolean }).hasFile ?? false;
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-mrep-"));
  mkdirSync(path.join(tmp, "library"), { recursive: true });
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start(); // seeds the built-in "Servarr HD+UHD" representation profile + roots
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  hdKey = await issueToken(["compat:radarr"]);
  uhdKey = await issueToken(["compat:radarr-4k"]);

  const movies = new MovieRepository(dbCtx.handle.db);
  movieId = await movies.create({ title: "Dune", year: 2021 });
  movieCompatId = await numericIdFor(dbCtx.handle.db, `movie:${movieId}`);
  await activateMovieRepresentation(dbCtx.handle.db, movieId, { slotKey: "1080p", label: "HD" });
  await activateMovieRepresentation(dbCtx.handle.db, movieId, { slotKey: "2160p", label: "UHD" });
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** The movie's entry in the persona's batched list (Seerr's library scan reads only this). */
const listEntry = async (persona: "radarr" | "radarr-4k") => {
  const res = await app.inject({ method: "GET", url: `/compat/${persona}/api/v3/movie`, headers: { "x-api-key": persona === "radarr-4k" ? uhdKey : hdKey } });
  expect(res.statusCode).toBe(200);
  return (res.json() as { id: number; hasFile: boolean; sizeOnDisk: number; qualityProfileId: number; tags: number[] }[]).find((m) => m.id === movieCompatId)!;
};
const detail = async (persona: "radarr" | "radarr-4k") =>
  (await app.inject({ method: "GET", url: `/compat/${persona}/api/v3/movie/${movieCompatId}`, headers: { "x-api-key": persona === "radarr-4k" ? uhdKey : hdKey } })).json() as { hasFile: boolean; sizeOnDisk: number; qualityProfileId: number; tags: number[] };

describe("Radarr HD/UHD persona semantics (V4-F3)", () => {
  it("HD present, UHD missing → /radarr hasFile=true, /radarr-4k hasFile=false", async () => {
    await fillSlot("1080p", "HD");
    expect(await movieHasFile("radarr")).toBe(true);
    expect(await movieHasFile("radarr-4k")).toBe(false);
  });

  it("D9: the batched movie list reports the persona's own slot, profile and tags like the detail DTO", async () => {
    const db = dbCtx.handle.db;
    // a non-default quality profile and a tag, so default/empty values would be visible
    const template = await db.selectFrom("quality_profiles").selectAll().orderBy("created_at").executeTakeFirstOrThrow();
    const profileId = randomUUID();
    await db.insertInto("quality_profiles").values({ ...template, id: profileId, name: "D9 fixture profile", created_at: new Date(Date.now() + 60_000).toISOString() }).execute();
    await db.updateTable("movies").set({ monitor_policy: profileId }).where("identity_id", "=", movieId).execute();
    const tag = await createTag(db, "d9-tag");
    await setTags(db, `movie:${movieId}`, [tag.id]);

    const hd = await listEntry("radarr");
    const uhd = await listEntry("radarr-4k");
    expect(hd.hasFile).toBe(true);
    expect(uhd.hasFile).toBe(false); // the HD file must not leak into the 4K persona's list
    expect(uhd.sizeOnDisk).toBe(0);
    for (const persona of ["radarr", "radarr-4k"] as const) {
      const [entry, dto] = [await listEntry(persona), await detail(persona)];
      expect({ hasFile: entry.hasFile, sizeOnDisk: entry.sizeOnDisk, qualityProfileId: entry.qualityProfileId, tags: entry.tags }).toEqual({
        hasFile: dto.hasFile,
        sizeOnDisk: dto.sizeOnDisk,
        qualityProfileId: dto.qualityProfileId,
        tags: dto.tags,
      });
      expect(entry.tags).toEqual([tag.id]);
    }
    const defaultProfileId = (await app.inject({ method: "GET", url: "/compat/radarr/api/v3/qualityprofile", headers: { "x-api-key": hdKey } })).json()[0].id;
    expect(hd.qualityProfileId).not.toBe(defaultProfileId);
  });

  it("acquiring UHD fills the UHD slot and leaves HD untouched", async () => {
    const hdPath = path.join(tmp, "library", "Movie.HD.mkv");
    await fillSlot("2160p", "UHD");
    expect(await movieHasFile("radarr")).toBe(true);
    expect(await movieHasFile("radarr-4k")).toBe(true);
    expect(existsSync(hdPath)).toBe(true); // HD file untouched by the UHD acquisition
  });

  it("deleting through the Radarr-4K persona removes ONLY UHD; HD is preserved", async () => {
    const hdPath = path.join(tmp, "library", "Movie.HD.mkv");
    const uhdPath = path.join(tmp, "library", "Movie.UHD.mkv");
    const res = await app.inject({ method: "DELETE", url: `/compat/radarr-4k/api/v3/movie/${movieCompatId}?deleteFiles=true`, headers: { "x-api-key": uhdKey } });
    expect(res.statusCode).toBe(200);
    // UHD recycled, HD preserved on disk
    expect(existsSync(uhdPath)).toBe(false);
    expect(existsSync(hdPath)).toBe(true);
    // the movie identity + HD slot survive; only the UHD persona now reports missing
    expect(await movieHasFile("radarr")).toBe(true);
    expect(await movieHasFile("radarr-4k")).toBe(false);
    // the movie entity still exists
    expect(await dbCtx.handle.db.selectFrom("movies").select("identity_id").where("identity_id", "=", movieId).executeTakeFirst()).toBeTruthy();
  });
});
