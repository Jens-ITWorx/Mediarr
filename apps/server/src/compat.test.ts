import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { numericIdFor } from "./services/compat.js";

/**
 * Seerr compatibility contract fixtures (SEERR_COMPAT_CONTRACT.md v1) + scoped tokens +
 * notification mesh. These assert the exact shapes Jellyseerr's servarr clients read.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let radarrKey: string;
let sonarrKey: string;

async function issueToken(scopes: string[], name: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/tokens",
    headers: { cookie },
    payload: { name, scopes },
  });
  expect(res.statusCode).toBe(201);
  return res.json().token as string;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-compat-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  // LAN notification targets require the explicit private-host allowlist (SSRF fail-closed)
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: ["127.0.0.1"] },
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  const c = setup.cookies.find((c) => c.name === "mediarr_session");
  cookie = `mediarr_session=${c!.value}`;

  // This fixture does not start the runtime, so seed the same policy/setup prerequisites as boot.
  const { ensureDefaultPolicies } = await import("./services/policy.js");
  await ensureDefaultPolicies(dbCtx.handle.db);
  const { ensureDefaultRepresentations } = await import("./services/representations.js");
  await ensureDefaultRepresentations(dbCtx.handle.db, runtime.libraryRoots);

  radarrKey = await issueToken(["compat:radarr"], "seerr-radarr");
  sonarrKey = await issueToken(["compat:sonarr"], "seerr-sonarr");
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("scoped tokens", () => {
  it("returns and persists the requested finite token lifetime", async () => {
    const before = Date.now();
    const issued = await app.inject({
      method: "POST",
      url: "/api/v1/tokens",
      headers: { cookie },
      payload: { name: "finite-metrics", scopes: ["metrics"], expiresInDays: 30 },
    });
    expect(issued.statusCode).toBe(201);
    const expiresAt = new Date(issued.json().expiresAt as string).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + (30 * 24 * 60 * 60 - 2) * 1_000);

    const list = await app.inject({ method: "GET", url: "/api/v1/tokens", headers: { cookie } });
    expect(
      list.json().tokens.find((token: { name: string }) => token.name === "finite-metrics")
    ).toMatchObject({ expiresAt: issued.json().expiresAt, expired: false });
  });

  it("compat persona rejects missing/wrong-scope keys", async () => {
    let res = await app.inject({ method: "GET", url: "/compat/radarr/api/v3/system/status" });
    expect(res.statusCode).toBe(401);
    // sonarr-scoped key against the radarr persona is refused
    res = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/system/status",
      headers: { "x-api-key": sonarrKey },
    });
    expect(res.statusCode).toBe(401);
  });

  it("accepts both X-Api-Key header and apikey query param", async () => {
    const viaHeader = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/system/status",
      headers: { "x-api-key": radarrKey },
    });
    expect(viaHeader.statusCode).toBe(200);
    const viaQuery = await app.inject({
      method: "GET",
      url: `/compat/radarr/api/v3/system/status?apikey=${radarrKey}`,
    });
    expect(viaQuery.statusCode).toBe(200);
  });

  it("metrics endpoint takes a metrics-scoped bearer token, not sessions", async () => {
    const unauth = await app.inject({ method: "GET", url: "/metrics" });
    expect(unauth.statusCode).toBe(401);
    const token = await issueToken(["metrics"], "prometheus");
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("mediarr_");
  });

  it("revoked tokens stop working", async () => {
    const token = await issueToken(["metrics"], "shortlived");
    const list = await app.inject({ method: "GET", url: "/api/v1/tokens", headers: { cookie } });
    const row = list.json().tokens.find((t: { name: string }) => t.name === "shortlived");
    await app.inject({
      method: "POST",
      url: `/api/v1/tokens/${row.id}/revoke`,
      headers: { cookie },
    });
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("radarr persona (Seerr contract)", () => {
  it("system/status claims Radarr with a urlBase", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/system/status",
      headers: { "x-api-key": radarrKey },
    });
    const body = res.json();
    expect(body.appName).toBe("Radarr");
    expect(body.version).toMatch(/^5\./);
    expect(body.urlBase).toBe("/compat/radarr");
    expect(body.mediarr).toBe(true);
  });

  it("qualityProfile ids are numeric and STABLE across calls", async () => {
    const first = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/qualityProfile",
      headers: { "x-api-key": radarrKey },
    });
    const second = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/qualityprofile", // lowercase alias
      headers: { "x-api-key": radarrKey },
    });
    expect(first.json().length).toBeGreaterThan(0);
    expect(typeof first.json()[0].id).toBe("number");
    expect(first.json()).toEqual(second.json());
  });

  it("rootfolder exposes the movie library root", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/rootfolder",
      headers: { "x-api-key": radarrKey },
    });
    const folders = res.json();
    expect(folders).toHaveLength(1);
    expect(folders[0].path).toContain("movies");
    expect(typeof folders[0].id).toBe("number");
  });

  it("lookup for an unknown tmdb id returns a stub with id 0 (never empty)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie/lookup?term=tmdb:603",
      headers: { "x-api-key": radarrKey },
    });
    const results = res.json();
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe(0);
    expect(results[0].tmdbId).toBe(603);
  });

  it("POST /movie adds + enqueues a search; lookup then finds it with id > 0", async () => {
    const add = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": radarrKey },
      payload: {
        title: "The Matrix",
        year: 1999,
        tmdbId: 603,
        qualityProfileId: 1,
        titleSlug: "603",
        minimumAvailability: "released",
        monitored: true,
        rootFolderPath: "/whatever/movies",
        addOptions: { searchForMovie: true },
      },
    });
    expect(add.statusCode).toBe(201);
    const movie = add.json();
    expect(movie.id).toBeGreaterThan(0);
    expect(movie.tmdbId).toBe(603);
    expect(movie.monitored).toBe(true);
    expect(movie.hasFile).toBe(false);

    const lookup = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie/lookup?term=tmdb:603",
      headers: { "x-api-key": radarrKey },
    });
    expect(lookup.json()[0].id).toBe(movie.id);

    // idempotent re-add resolves to the same movie (Seerr may retry)
    const again = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": radarrKey },
      payload: { title: "The Matrix", year: 1999, tmdbId: 603 },
    });
    expect(again.json().id).toBe(movie.id);

    const jobs = await dbCtx.handle.db
      .selectFrom("jobs")
      .selectAll()
      .where("type", "=", "acquire.search")
      .execute();
    expect(jobs.length).toBeGreaterThan(0);
    expect(JSON.parse(jobs[0]!.payload as string).resourceRef).toMatch(/^movie:/);
  });

  it("maps Radarr minimumAvailability on add and refuses values Mediarr cannot represent", async () => {
    const refused = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": radarrKey },
      payload: { title: "Deleted Avail", year: 2001, tmdbId: 990001, minimumAvailability: "deleted" },
    });
    expect(refused.statusCode).toBe(400);
    expect(
      await dbCtx.handle.db
        .selectFrom("movies")
        .select("identity_id")
        .where("title", "=", "Deleted Avail")
        .executeTakeFirst()
    ).toBeUndefined();
    const added = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": radarrKey },
      payload: { title: "Cinema Avail", year: 2001, tmdbId: 990002, minimumAvailability: "inCinemas" },
    });
    expect(added.statusCode, added.body).toBe(201);
    expect(added.json().minimumAvailability).toBe("inCinemas");
  });

  it("a client round trip of a legacy movie keeps its legacy rule; another value is explicit", async () => {
    const list = (
      await app.inject({ method: "GET", url: "/compat/radarr/api/v3/movie", headers: { "x-api-key": radarrKey } })
    ).json() as { id: number; tmdbId: number; minimumAvailability: string }[];
    const dto = list.find((m) => m.tmdbId === 990002)!;
    const alias = await dbCtx.handle.db
      .selectFrom("movies")
      .select("identity_id")
      .where("title", "=", "Cinema Avail")
      .executeTakeFirstOrThrow();
    await dbCtx.handle.db
      .updateTable("movies")
      .set({ minimum_availability: "legacy_status" })
      .where("identity_id", "=", alias.identity_id)
      .execute();
    const stored = async () =>
      (
        await dbCtx.handle.db
          .selectFrom("movies")
          .select("minimum_availability")
          .where("identity_id", "=", alias.identity_id)
          .executeTakeFirstOrThrow()
      ).minimum_availability;
    const put = (minimumAvailability: string) =>
      app.inject({
        method: "PUT",
        url: "/compat/radarr/api/v3/movie",
        headers: { "x-api-key": radarrKey },
        payload: { ...dto, minimumAvailability },
      });
    const echoed = await put("released");
    expect(echoed.statusCode, echoed.body).toBe(200);
    expect(echoed.json().minimumAvailability).toBe("released");
    expect(await stored()).toBe("legacy_status");
    expect((await put("announced")).statusCode).toBe(200);
    expect(await stored()).toBe("announced");
    expect((await put("released")).statusCode).toBe(200);
    expect(await stored()).toBe("released");
  });

  it("GET /movie lists the library; PUT updates monitored", async () => {
    const list = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": radarrKey },
    });
    const movie = list.json().find((m: { tmdbId: number }) => m.tmdbId === 603);
    expect(movie).toBeTruthy();

    const put = await app.inject({
      method: "PUT",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": radarrKey },
      payload: { id: movie.id, monitored: false },
    });
    expect(put.json().monitored).toBe(false);
  });

  it("an imported single-version movie reports its file with path, quality and probe", async () => {
    const db = dbCtx.handle.db;
    const list = await app.inject({ method: "GET", url: "/compat/radarr/api/v3/movie", headers: { "x-api-key": radarrKey } });
    const movie = list.json().find((m: { tmdbId: number }) => m.tmdbId === 603);
    const ref = await db.selectFrom("compat_numeric_ids").select("resource_ref").where("numeric_id", "=", movie.id).executeTakeFirstOrThrow();
    const identityId = ref.resource_ref.slice("movie:".length);
    const edition = await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", identityId).executeTakeFirstOrThrow();
    const original = await db.selectFrom("movies").select("representation_profile_id").where("identity_id", "=", identityId).executeTakeFirstOrThrow();
    const single = await db.selectFrom("representation_profiles").select("id")
      .where("domain", "=", "movie").where("name", "=", "Default (single)").executeTakeFirstOrThrow();
    const now = new Date().toISOString();
    await db.insertInto("file_assets").values({
      id: "compat-movie-file", path: "/movies/The Matrix (1999)/The Matrix (1999).mkv", size_bytes: 4096, mtime: null,
      media_info: JSON.stringify({ video: { codec: "x265", width: 3840, height: 2160 }, audio: [{ codec: "EAC3", channels: 5.1 }] }),
      discovered_at: now, verified_at: now, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null,
      link_count: null, quick_hash: null, import_quality: "Bluray-2160p", import_revision: null, post_processing_until: null,
    }).execute();
    await new MovieRepository(db).attachFile(edition.id, "compat-movie-file");
    await db.updateTable("movies").set({ representation_profile_id: single.id }).where("identity_id", "=", identityId).execute();
    try {
      for (const url of ["/compat/radarr/api/v3/movie", `/compat/radarr/api/v3/movie/${movie.id}`]) {
        const res = await app.inject({ method: "GET", url, headers: { "x-api-key": radarrKey } });
        const body = res.json();
        const found = Array.isArray(body) ? body.find((m: { id: number }) => m.id === movie.id) : body;
        expect(found.hasFile).toBe(true);
      }
      const one = await app.inject({ method: "GET", url: `/compat/radarr/api/v3/movie/${movie.id}`, headers: { "x-api-key": radarrKey } });
      expect(one.json().movieFile).toMatchObject({
        path: "/movies/The Matrix (1999)/The Matrix (1999).mkv", size: 4096,
        quality: { quality: { name: "Bluray-2160p", resolution: 2160 } },
        mediaInfo: { videoCodec: "x265", audioCodec: "EAC3", audioChannels: 5.1 },
      });
    } finally {
      await db.updateTable("movies").set({ representation_profile_id: original.representation_profile_id }).where("identity_id", "=", identityId).execute();
      await db.deleteFrom("movie_edition_files").where("file_asset_id", "=", "compat-movie-file").execute();
      await db.deleteFrom("file_assets").where("id", "=", "compat-movie-file").execute();
    }
  });

  it("MoviesSearch command enqueues acquire jobs", async () => {
    const list = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": radarrKey },
    });
    const id = list.json()[0].id;
    const before = await dbCtx.handle.db
      .selectFrom("jobs")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("type", "=", "acquire.search")
      .executeTakeFirstOrThrow();
    const res = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/command",
      headers: { "x-api-key": radarrKey },
      payload: { name: "MoviesSearch", movieIds: [id] },
    });
    expect(res.statusCode).toBe(201);
    const after = await dbCtx.handle.db
      .selectFrom("jobs")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("type", "=", "acquire.search")
      .executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n) + 1);
  });

  it("DELETE removes a legacy unassigned library entry and records an event (files untouched)", async () => {
    // Newly added personas have HD/UHD setup and delete only their own representation. This
    // separate legacy fixture retains the whole-item deletion/tombstone contract without setup.
    const identityId = await new MovieRepository(dbCtx.handle.db).create({
      title: "Deletable",
      year: 2020,
    });
    await new IdentityRepository(dbCtx.handle.db).setExternalAlias(identityId, {
      provider: "tmdb",
      namespace: "movie",
      value: "99999",
    });
    const id = await numericIdFor(dbCtx.handle.db, `movie:${identityId}`);
    const del = await app.inject({
      method: "DELETE",
      url: `/compat/radarr/api/v3/movie/${id}?deleteFiles=false`,
      headers: { "x-api-key": radarrKey },
    });
    expect(del.statusCode).toBe(200);
    const tombstone = await dbCtx.handle.db
      .selectFrom("deletion_tombstones")
      .select(["resource_ref", "identity_id", "title", "year", "reason", "blocks_reacquire"])
      .where("resource_ref", "=", `movie:${identityId}`)
      .where("cleared_at", "is", null)
      .executeTakeFirst();
    expect(tombstone).toMatchObject({ title: "Deletable", year: 2020, reason: "operator_deleted", blocks_reacquire: 1 });
    const lookup = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie/lookup?term=tmdb:99999",
      headers: { "x-api-key": radarrKey },
    });
    expect(lookup.json()[0].id).toBe(0);
    // the provider id is free again, so a later add creates the film instead of a 409/500
    expect(await new IdentityRepository(dbCtx.handle.db).findByExternalAlias("tmdb", "movie", "99999")).toEqual([]);
  });
});

describe("deleted series can be added again", () => {
  it("DELETE releases the series and episode provider ids", async () => {
    const db = dbCtx.handle.db;
    const repo = new SeriesRepository(db);
    const identities = new IdentityRepository(db);
    const seriesId = await repo.create({ title: "Removable", year: 2019 });
    await identities.setExternalAlias(seriesId, { provider: "tvdb", namespace: "series", value: "777001" });
    await identities.setExternalAlias(seriesId, { provider: "tmdb", namespace: "series", value: "777002" });
    await repo.addSeason(seriesId, 1);
    const episodeId = await repo.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Pilot" });
    await identities.setExternalAlias(episodeId, { provider: "tmdb", namespace: "episode", value: "777003" });
    const id = await numericIdFor(db, `series:${seriesId}`);
    const del = await app.inject({
      method: "DELETE",
      url: `/compat/sonarr/api/v3/series/${id}?deleteFiles=false`,
      headers: { "x-api-key": sonarrKey },
    });
    expect(del.statusCode).toBe(200);
    expect(await db.selectFrom("series").select("identity_id").where("identity_id", "=", seriesId).execute()).toEqual([]);
    expect(await identities.findByExternalAlias("tvdb", "series", "777001")).toEqual([]);
    expect(await identities.findByExternalAlias("tmdb", "series", "777002")).toEqual([]);
    expect(await identities.findByExternalAlias("tmdb", "episode", "777003")).toEqual([]);
  });
});

describe("sonarr persona (Seerr contract)", () => {
  let seriesCompatId = 0;

  it("system/status claims Sonarr v4 (language profiles optional)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/compat/sonarr/api/v3/system/status",
      headers: { "x-api-key": sonarrKey },
    });
    expect(res.json().appName).toBe("Sonarr");
    expect(res.json().version).toMatch(/^4\./);
  });

  it("POST /series creates seasons and enqueues monitored-season searches", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": sonarrKey },
      payload: {
        title: "Severance",
        year: 2022,
        tvdbId: 371980,
        qualityProfileId: 1,
        seasons: [
          { seasonNumber: 1, monitored: true },
          { seasonNumber: 2, monitored: false },
        ],
        seasonFolder: true,
        monitored: true,
        rootFolderPath: "/whatever/tv",
        seriesType: "standard",
        addOptions: { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true },
      },
    });
    expect(res.statusCode).toBe(201);
    const series = res.json();
    seriesCompatId = series.id;
    expect(series.tvdbId).toBe(371980);
    expect(series.seasons).toHaveLength(2);
    expect(series.seasons[0].statistics).toEqual({
      episodeFileCount: 0,
      episodeCount: 0,
      totalEpisodeCount: 0,
      percentOfEpisodes: 0,
    });

    const seasonJobs = await dbCtx.handle.db
      .selectFrom("jobs")
      .selectAll()
      .where("type", "=", "acquire.search")
      .execute();
    const seasonRefs = seasonJobs
      .map((j) => JSON.parse(j.payload as string).resourceRef as string)
      .filter((r) => r.startsWith("season:"));
    expect(seasonRefs).toHaveLength(1); // only the MONITORED season
    expect(seasonRefs[0]).toMatch(/:1$/);
  });

  it("episode list + monitor round-trip with stable numeric ids", async () => {
    // seed episodes through the internal domain API (metadata providers do this in production)
    const seriesRepo = new SeriesRepository(dbCtx.handle.db);
    const ref = await dbCtx.handle.db
      .selectFrom("compat_numeric_ids")
      .select("resource_ref")
      .where("numeric_id", "=", seriesCompatId)
      .executeTakeFirstOrThrow();
    const identityId = ref.resource_ref.slice("series:".length);
    await seriesRepo.addEpisode(identityId, {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Good News About Hell",
    });
    await seriesRepo.addEpisode(identityId, {
      seasonNumber: 1,
      episodeNumber: 2,
      title: "Half Loop",
    });

    const list = await app.inject({
      method: "GET",
      url: `/compat/sonarr/api/v3/episode?seriesId=${seriesCompatId}`,
      headers: { "x-api-key": sonarrKey },
    });
    const episodes = list.json();
    expect(episodes).toHaveLength(2);
    expect(episodes[0].seasonNumber).toBe(1);
    expect(typeof episodes[0].id).toBe("number");

    const put = await app.inject({
      method: "PUT",
      url: "/compat/sonarr/api/v3/episode/monitor",
      headers: { "x-api-key": sonarrKey },
      payload: { episodeIds: [episodes[0].id], monitored: false },
    });
    expect(put.json()).toEqual([{ id: episodes[0].id, monitored: false }]);

    const relisted = await app.inject({
      method: "GET",
      url: `/compat/sonarr/api/v3/episode?seriesId=${seriesCompatId}`,
      headers: { "x-api-key": sonarrKey },
    });
    expect(relisted.json()[0].monitored).toBe(false);
    expect(relisted.json()[0].id).toBe(episodes[0].id); // id stability
  });

  it("episode list carries the episode file and EpisodeSearch queues that episode", async () => {
    const db = dbCtx.handle.db;
    const ref = await db.selectFrom("compat_numeric_ids").select("resource_ref")
      .where("numeric_id", "=", seriesCompatId).executeTakeFirstOrThrow();
    const identityId = ref.resource_ref.slice("series:".length);
    const episode = await db.selectFrom("episodes").select("identity_id")
      .where("series_identity_id", "=", identityId).where("episode_number", "=", 1).executeTakeFirstOrThrow();
    const now = new Date().toISOString();
    await db.insertInto("file_assets").values({
      id: "compat-episode-file", path: "/tv/Show/Season 01/Show - S01E01.mkv", size_bytes: 2048, mtime: null,
      media_info: JSON.stringify({ video: { codec: "HEVC", width: 1920, height: 1080 } }), discovered_at: now,
      verified_at: now, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null,
      link_count: null, quick_hash: null, import_quality: "WEBDL-1080p", import_revision: null, post_processing_until: null,
    }).execute();
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: episode.identity_id, file_asset_id: "compat-episode-file" }).execute();
    // A series imported from Sonarr carries a single-slot representation profile: the HD persona
    // must report its files and native monitoring, not an empty HD slot.
    const original = await db.selectFrom("series").select("representation_profile_id")
      .where("identity_id", "=", identityId).executeTakeFirstOrThrow();
    const single = await db.selectFrom("representation_profiles").select("id")
      .where("domain", "=", "series").where("name", "=", "Default (single)").executeTakeFirstOrThrow();
    await db.updateTable("series").set({ representation_profile_id: single.id }).where("identity_id", "=", identityId).execute();
    try {
      const list = await app.inject({
        method: "GET",
        url: `/compat/sonarr/api/v3/episode?seriesId=${seriesCompatId}&includeEpisodeFile=true`,
        headers: { "x-api-key": sonarrKey },
      });
      const [first, second] = list.json();
      expect(first.hasFile).toBe(true);
      expect(first.episodeFile).toMatchObject({
        path: "/tv/Show/Season 01/Show - S01E01.mkv", size: 2048, seasonNumber: 1,
        quality: { quality: { name: "WEBDL-1080p", resolution: 1080 } },
        mediaInfo: { videoCodec: "HEVC", resolution: "1920x1080" },
      });
      expect(second.episodeFile).toBeUndefined();
      const series = await app.inject({ method: "GET", url: `/compat/sonarr/api/v3/series/${seriesCompatId}`, headers: { "x-api-key": sonarrKey } });
      expect(series.json().statistics.episodeFileCount).toBe(1);
      const plain = await app.inject({
        method: "GET",
        url: `/compat/sonarr/api/v3/episode?seriesId=${seriesCompatId}`,
        headers: { "x-api-key": sonarrKey },
      });
      expect(plain.json()[0].episodeFile).toBeUndefined();

      const count = async () => Number((await db.selectFrom("jobs").select((eb) => eb.fn.countAll<number>().as("n"))
        .where("type", "=", "acquire.search").executeTakeFirstOrThrow()).n);
      const before = await count();
      const search = await app.inject({
        method: "POST",
        url: "/compat/sonarr/api/v3/command",
        headers: { "x-api-key": sonarrKey },
        payload: { name: "EpisodeSearch", episodeIds: [first.id] },
      });
      expect(search.statusCode).toBe(201);
      expect(await count()).toBe(before + 1);
    } finally {
      await db.updateTable("series").set({ representation_profile_id: original.representation_profile_id })
        .where("identity_id", "=", identityId).execute();
      await db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", "compat-episode-file").execute();
      await db.deleteFrom("file_assets").where("id", "=", "compat-episode-file").execute();
    }
  });

  it("PUT /series toggles season monitoring", async () => {
    const put = await app.inject({
      method: "PUT",
      url: "/compat/sonarr/api/v3/series",
      headers: { "x-api-key": sonarrKey },
      payload: { id: seriesCompatId, seasons: [{ seasonNumber: 2, monitored: true }] },
    });
    const updated = put.json();
    const season2 = updated.seasons.find((s: { seasonNumber: number }) => s.seasonNumber === 2);
    expect(season2.monitored).toBe(true);
  });

  it("languageprofile is served for pre-v4 Seerr tolerance", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/compat/sonarr/api/v3/languageprofile",
      headers: { "x-api-key": sonarrKey },
    });
    expect(res.json()[0].id).toBe(1);
  });
});

describe("compat tag replacement", () => {
  it.each(["movie", "series"] as const)(
    "keeps the prior %s tags on a typed validation error and accepts an explicit clear",
    async (domain) => {
      const db = dbCtx.handle.db;
      const identityId = await (domain === "movie"
        ? new MovieRepository(db).create({ title: "HTTP tagged movie" })
        : new SeriesRepository(db).create({ title: "HTTP tagged series" }));
      const id = await numericIdFor(db, `${domain}:${identityId}`);
      const persona = domain === "movie" ? "radarr" : "sonarr";
      const headers = { "x-api-key": domain === "movie" ? radarrKey : sonarrKey };
      const created = await app.inject({
        method: "POST",
        url: `/compat/${persona}/api/v3/tag`,
        headers,
        payload: { label: `HTTP ${domain} scope` },
      });
      expect(created.statusCode).toBe(201);
      const tag = created.json() as { id: number };
      const url = `/compat/${persona}/api/v3/${domain}`;
      const assigned = await app.inject({
        method: "PUT",
        url,
        headers,
        payload: { id, tags: [tag.id, tag.id] },
      });
      expect(assigned.statusCode).toBe(200);
      expect(assigned.json().tags).toEqual([tag.id]);
      const rejected = await app.inject({
        method: "PUT",
        url,
        headers,
        payload: { id, tags: [999999] },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().code).toBe("VALIDATION_FAILED");
      const detail = await app.inject({ method: "GET", url: `${url}/${id}`, headers });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().tags).toEqual([tag.id]);
      const cleared = await app.inject({ method: "PUT", url, headers, payload: { id, tags: [] } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().tags).toEqual([]);
    }
  );
});

describe("notification mesh", () => {
  let received: { url: string; body: unknown }[] = [];
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let data = "";
      req.on("data", (c: Buffer) => (data += c.toString()));
      req.on("end", () => {
        received.push({ url: req.url ?? "", body: data ? JSON.parse(data) : null });
        res.writeHead(200).end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => server.close());

  it("delivers matching events through the durable outbox to a webhook target", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
      payload: {
        kind: "webhook",
        name: "test-hook",
        settings: { url: `http://127.0.0.1:${port}/hook` },
        events: ["grab.*"],
      },
    });
    expect(create.statusCode).toBe(201);

    received = [];
    // append now awaits the notification fan-out hook: the outbox row is guaranteed to exist
    // once this resolves — no polling, deterministic on both dialects.
    await runtime.events.append("grab.failed", {
      resourceRef: "movie:test",
      payload: { reason: "no client" },
    });
    const pending = await dbCtx.handle.db
      .selectFrom("outbox")
      .selectAll()
      .where("kind", "=", "notification")
      .where("status", "=", "pending")
      .execute();
    expect(pending).toHaveLength(1); // fan-out enqueued synchronously with append
    await runtime.outbox.dispatchOnce();
    expect(received).toHaveLength(1);
    const body = received[0]!.body as { event: string; resourceRef: string; source: string };
    // §1 — the message carries the NORMALIZED class, not the internal event name. Forwarding raw
    // job-engine types is exactly the noise the intelligence layer exists to remove.
    expect(body.event).toBe("ACQUISITION_FAILED");
    expect(body.resourceRef).toBe("movie:test");
    expect(body.source).toBe("mediarr");
  });

  it("removes credential canaries across event, incident, outbox and rendered delivery", async () => {
    const canaries = [
      "CHAIN_BEARER",
      "CHAIN_PASSWORD",
      "CHAIN_QUERY",
      "CHAIN_WEBHOOK",
      "CHAIN_DSN",
      "CHAIN_COOKIE",
      "CHAIN_NESTED",
      "CHAIN_JSON_PASSWORD",
      "CHAIN_JSON_TOKEN",
      "CHAIN_JSON_CLIENT_SECRET",
      "CHAIN_JSON_WEBHOOK_URL",
    ];
    received = [];
    await runtime.events.append("grab.failed", {
      resourceRef: "movie:secret-canary",
      payload: {
        reason:
          'provider body {"password":"CHAIN_JSON_PASSWORD","access_token":"CHAIN_JSON_TOKEN","client_secret":"CHAIN_JSON_CLIENT_SECRET","webhookUrl":"https://hooks.example.invalid/CHAIN_JSON_WEBHOOK_URL","safe":"upstream context"}; ' +
          "Bearer CHAIN_BEARER failed at https://user:CHAIN_PASSWORD@example.invalid/?token=CHAIN_QUERY; " +
          "webhook https://discord.com/api/webhooks/123/CHAIN_WEBHOOK; " +
          "Host=db.invalid;Password=CHAIN_DSN;Database=mediarr\nCookie: sid=CHAIN_COOKIE",
        nested: [{ apiKey: "CHAIN_NESTED" }],
      },
    });

    const event = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("resource_ref", "=", "movie:secret-canary")
      .executeTakeFirstOrThrow();
    const incident = await dbCtx.handle.db
      .selectFrom("notification_incidents")
      .selectAll()
      .where("resource_ref", "=", "movie:secret-canary")
      .executeTakeFirstOrThrow();
    const pending = await dbCtx.handle.db
      .selectFrom("outbox")
      .selectAll()
      .where("kind", "=", "notification")
      .where("status", "=", "pending")
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    for (const stage of [event, incident, pending]) {
      const serialized = JSON.stringify(stage);
      for (const canary of canaries) expect(serialized).not.toContain(canary);
    }

    await runtime.outbox.dispatchOnce();
    expect(received).toHaveLength(1);
    const rendered = JSON.stringify(received[0]);
    for (const canary of canaries) expect(rendered).not.toContain(canary);
    expect(rendered).toContain("client_secret");
    expect(rendered).toContain("webhookUrl");
    expect(rendered).toContain("[REDACTED]");
    expect(rendered).toContain("example.invalid");
    expect(rendered).toContain("upstream context");
  });

  it("ignores events no target subscribes to", async () => {
    received = [];
    // fan-out is awaited in append; an unsubscribed event enqueues nothing (deterministic)
    await runtime.events.append("sessions.cleaned", { payload: {} });
    await runtime.outbox.dispatchOnce();
    expect(received).toHaveLength(0);
  });

  it("test endpoint reports delivery failures honestly", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
      payload: {
        kind: "webhook",
        name: "dead-hook",
        settings: { url: "http://127.0.0.1:1/nowhere" },
        events: ["*"],
      },
    });
    const id = create.json().id;
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/targets/${id}/test`,
      headers: { cookie },
    });
    expect(res.json().ok).toBe(false);
    expect(res.json().error).toBeTruthy();
  });

  it("settings are redacted in listings and preserved through redacted round-trips", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
      payload: {
        kind: "telegram",
        name: "tg",
        settings: { botToken: "1234:secret", chatId: "42" },
        events: ["import.*"],
      },
    });
    const id = create.json().id;
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
    });
    const target = list.json().targets.find((t: { id: string }) => t.id === id);
    expect(target.settings.botToken).toBe("•••");
    expect(target.settings.chatId).toBe("42");

    // PUT back the redacted value: the stored secret must survive
    await app.inject({
      method: "PUT",
      url: `/api/v1/notifications/targets/${id}`,
      headers: { cookie },
      payload: { settings: { botToken: "•••", chatId: "43" } },
    });
    const row = await dbCtx.handle.db
      .selectFrom("notification_targets")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.settings)).toEqual({ botToken: "1234:secret", chatId: "43" });
  });
});

describe("webhook ingestion", () => {
  it("requires a webhook-ingest token and lands in the event ledger", async () => {
    const unauth = await app.inject({
      method: "POST",
      url: "/webhooks/seerr",
      payload: { notification_type: "MEDIA_APPROVED" },
    });
    expect(unauth.statusCode).toBe(401);

    const token = await issueToken(["webhook-ingest"], "seerr-webhook");
    const res = await app.inject({
      method: "POST",
      url: `/webhooks/seerr?token=${token}`,
      payload: { notification_type: "MEDIA_APPROVED", subject: "The Matrix" },
    });
    expect(res.statusCode).toBe(202);

    const events = await runtime.events.list({ type: "webhook.seerr" });
    expect(events.length).toBe(1);
    expect((events[0]!.payload as { subject: string }).subject).toBe("The Matrix");
  });

  it("bounds payload fields, request bytes, source names and requests per token", async () => {
    const token = await issueToken(["webhook-ingest"], "bounded-webhook");
    const headers = { "x-api-key": token };
    const before = (await runtime.events.list({ type: "webhook.seerr", limit: 500 })).length;
    const longField = await app.inject({
      method: "POST",
      url: "/webhooks/seerr",
      headers,
      payload: { subject: "x".repeat(1025) },
    });
    expect(longField.statusCode).toBe(400);

    const oversized = await app.inject({
      method: "POST",
      url: "/webhooks/seerr",
      headers,
      payload: { ignored: "x".repeat(20 * 1024) },
    });
    expect(oversized.statusCode).toBe(413);

    const badSource = await app.inject({
      method: "POST",
      url: "/webhooks/not%20a%20source",
      headers,
      payload: {},
    });
    expect(badSource.statusCode).toBe(400);

    for (let i = 0; i < 30; i++) {
      const accepted = await app.inject({
        method: "POST",
        url: "/webhooks/seerr",
        headers,
        payload: { event: `event-${i}` },
      });
      expect(accepted.statusCode).toBe(202);
    }
    for (let i = 0; i < 100; i++) {
      const limited = await app.inject({
        method: "POST",
        url: "/webhooks/seerr",
        headers,
        payload: { event: `limited-${i}` },
      });
      expect(limited.statusCode).toBe(429);
    }
    const after = (await runtime.events.list({ type: "webhook.seerr", limit: 500 })).length;
    expect(after - before).toBe(30);
  });
});
