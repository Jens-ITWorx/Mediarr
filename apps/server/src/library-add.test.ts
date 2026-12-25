import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository as FixtureSeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Search-driven Add Movie / Add Series (master TODO 076/077/082/083): TMDB candidates with artwork
 * and disambiguation, add with a TMDB alias (never the identity), the series' seasons + episodes
 * synced by a durable job with the chosen monitoring mode, and an honest "not configured" answer
 * without a key. A local stub stands in for TMDB.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let stub: Server;
const requests: string[] = [];
let refreshedEpisodes = false;
let preferenceSeason = false;
const fixtureSeriesIds = new Set(["1668"]);
const tvdbByTmdb = new Map<string, { id: string; responseId: string }>();

/** Each synthetic provider show is bound to its own canonical Series, never another copy's ID. */
async function boundFixtureSeries(title: string) {
  const id = await new FixtureSeriesRepository(dbCtx.handle.db).create({ title });
  const tmdbId = String(900_000 + fixtureSeriesIds.size);
  fixtureSeriesIds.add(tmdbId);
  expect((await new IdentityRepository(dbCtx.handle.db).setExternalAlias(id, {
    provider: "tmdb", namespace: "series", value: tmdbId, confidence: 1,
  })).conflictId).toBeNull();
  return { id, tmdbId };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-library-add-"));
  stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    requests.push(url.pathname);
    res.setHeader("content-type", "application/json");
    const requested = url.pathname;
    const tmdbId = /^\/tv\/([1-9]\d*)/.exec(requested)?.[1];
    const p = tmdbId && fixtureSeriesIds.has(tmdbId)
      ? requested.replace(/^\/tv\/\d+/, "/tv/1668") : requested;
    const episodeId = (id: number) => tmdbId === "1668" ? id : Number(tmdbId) * 100 + id;
    const found = /^\/find\/(\d+)$/.exec(requested);
    if (found && url.searchParams.get("external_source") === "tvdb_id") {
      const match = [...tvdbByTmdb.entries()].find(([, ref]) => ref.id === found[1]);
      return res.end(JSON.stringify({ tv_results: match ? [{ id: Number(match[0]) }] : [] }));
    }
    if (p === "/search/movie") {
      return res.end(
        JSON.stringify({
          results: [
            { id: 603, title: "The Matrix", original_title: "The Matrix", release_date: "1999-03-31", overview: "A hacker learns the truth.", poster_path: "/matrix.jpg", vote_average: 8.2, popularity: 90, original_language: "en" },
            { id: 604, title: "The Matrix Reloaded", release_date: "2003-05-15", overview: "Sequel.", poster_path: null, vote_average: 7, popularity: 60 },
          ],
        })
      );
    }
    if (p === "/search/tv") {
      return res.end(JSON.stringify({ results: [{ id: 1668, name: "Friends", first_air_date: "1994-09-22", overview: "Six friends.", poster_path: "/friends.jpg", vote_average: 8.4, popularity: 300, original_language: "en" }] }));
    }
    if (p === "/tv/1668") {
      return res.end(
        JSON.stringify({
          id: Number(tmdbId),
          name: "Friends",
          first_air_date: "1994-09-22",
          status: "Ended",
          in_production: false,
          type: "Scripted",
          seasons: [
            { season_number: 0, name: "Specials", episode_count: 1, air_date: "1995-01-01" },
            { season_number: 1, name: "Season 1", episode_count: 2, air_date: "1994-09-22" },
            { season_number: 2, name: "Season 2", episode_count: 2, air_date: "1995-09-21" },
            ...(preferenceSeason ? [{ season_number: 3, name: "Season 3", episode_count: 2, air_date: "1996-01-01" }] : []),
          ],
          external_ids: { tvdb_id: tmdbId ? Number(tvdbByTmdb.get(tmdbId)?.responseId) : null },
          images: {},
        })
      );
    }
    if (p === "/tv/1668/season/0") return res.end(JSON.stringify({ episodes: [{ id: episodeId(1), season_number: 0, episode_number: 1, name: "Special", air_date: "1995-01-01" }] }));
    if (p === "/tv/1668/season/1") {
      return res.end(JSON.stringify({ episodes: [{ id: episodeId(2), season_number: 1, episode_number: 1, name: refreshedEpisodes ? "Corrected pilot" : "Pilot", air_date: refreshedEpisodes ? "1994-09-23" : "1994-09-22" }, { id: episodeId(3), season_number: 1, episode_number: 2, name: "The One with the Sonogram", air_date: "1994-09-29" }, ...(refreshedEpisodes ? [{ id: episodeId(6), season_number: 1, episode_number: 3, name: "Newly announced episode", air_date: "2099-02-01" }] : [])] }));
    }
    if (p === "/tv/1668/season/2") {
      return res.end(JSON.stringify({ episodes: [{ id: episodeId(4), season_number: 2, episode_number: 1, name: "The One with Ross's New Girlfriend", air_date: "1995-09-21" }, { id: episodeId(5), season_number: 2, episode_number: 2, name: "Future", air_date: "2099-01-01" }] }));
    }
    if (p === "/tv/1668/season/3") return res.end(JSON.stringify({ episodes: [
      { id: episodeId(7), season_number: 3, episode_number: 1, name: "Past", air_date: "1996-01-01" },
      { id: episodeId(8), season_number: 3, episode_number: 2, name: "Future", air_date: "2099-01-01" },
    ] }));
    if (p === "/movie/603") return res.end(JSON.stringify({ id: 603, title: "The Matrix", release_date: "1999-03-31", poster_path: "/matrix.jpg", genres: [], external_ids: {}, images: {}, release_dates: { results: [] } }));
    res.statusCode = p === "/tv/99998" ? 503 : 404;
    res.end("{}");
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  process.env.TMDB_ENDPOINT = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error", MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: { allowPrivateHosts: ["127.0.0.1"] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  delete process.env.TMDB_ENDPOINT;
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  stub.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function api(method: string, url: string, body?: unknown) {
  return app.inject({ method: method as "GET", url: `/api/v1${url}`, headers: { cookie }, ...(body !== undefined ? { payload: body as object } : {}) });
}

async function waitJobs(type: string): Promise<string[]> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rows = await dbCtx.handle.db.selectFrom("jobs").select(["status"]).where("type", "=", type).execute();
    if (rows.length > 0 && rows.every((r) => r.status === "succeeded" || r.status === "failed" || r.status === "cancelled")) return rows.map((r) => r.status);
    await new Promise((r) => setTimeout(r, 40));
  }
  return ["timeout"];
}

describe("search-driven add flows", () => {
  it("answers honestly without a TMDB key, then searches with artwork once configured", async () => {
    const before = await api("GET", "/library/search?domain=movie&q=matrix");
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ configured: false, provider: "tmdb", results: [] });

    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    const res = await api("GET", "/library/search?domain=movie&q=matrix&year=1999");
    expect(res.statusCode).toBe(200);
    const body = res.json<{ configured: boolean; results: { tmdbId: string; title: string; year: number | null; posterUrl: string | null; overview: string | null; libraryId: string | null }[] }>();
    expect(body.configured).toBe(true);
    expect(body.results[0]?.posterUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
    expect(body.results.map((r) => [r.tmdbId, r.title, r.year, r.posterUrl != null, r.libraryId])).toEqual([
      ["603", "The Matrix", 1999, true, null],
      ["604", "The Matrix Reloaded", 2003, false, null],
    ]);
    expect((await api("GET", "/library/search?domain=book&q=matrix")).statusCode).toBe(400);
  });

  it("adds a movie with its TMDB alias, and a second add of the same id returns the existing movie", async () => {
    const res = await api("POST", "/movies", { title: "The Matrix", year: 1999, tmdbId: "603" });
    expect(res.statusCode).toBe(201);
    const { id } = res.json<{ id: string; existed: boolean }>();
    const again = await api("POST", "/movies", { title: "The Matrix (dupe)", tmdbId: "603" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id, existed: true });
    const aliases = await dbCtx.handle.db.selectFrom("external_aliases").select(["provider", "namespace", "value"]).where("identity_id", "=", id).execute();
    expect(aliases).toEqual([expect.objectContaining({ provider: "tmdb", namespace: "movie", value: "603" })]);
    const search = (await api("GET", "/library/search?domain=movie&q=matrix")).json<{ results: { libraryId: string | null }[] }>();
    expect(search.results[0]!.libraryId).toBe(id);
  });

  it("adds a series and syncs seasons + episodes with the chosen monitoring mode in a durable job", async () => {
    const res = await api("POST", "/series", { title: "Friends", tmdbId: "1668", monitorMode: "lastSeason", seriesType: "standard" });
    expect(res.statusCode).toBe(201);
    const { id, episodeSync } = res.json<{ id: string; episodeSync: boolean }>();
    expect(episodeSync).toBe(true);
    expect(await waitJobs("series.sync-episodes")).toEqual(["succeeded"]);

    const rows = await dbCtx.handle.db
      .selectFrom("episodes")
      .select(["season_number", "episode_number", "title", "air_date", "monitored"])
      .where("series_identity_id", "=", id)
      .orderBy("season_number")
      .orderBy("episode_number")
      .execute();
    expect(rows.map((r) => [r.season_number, r.episode_number, r.monitored])).toEqual([
      [0, 1, 0],
      [1, 1, 0],
      [1, 2, 0],
      [2, 1, 1],
      [2, 2, 1],
    ]);
    expect(rows[1]).toMatchObject({ title: "Pilot", air_date: "1994-09-22" });
    const seasons = await dbCtx.handle.db.selectFrom("seasons").select(["season_number", "monitored"]).where("series_identity_id", "=", id).orderBy("season_number").execute();
    expect(seasons.map((s) => [s.season_number, s.monitored])).toEqual([
      [0, 0],
      [1, 0],
      [2, 1],
    ]);
    const series = await dbCtx.handle.db.selectFrom("series").select(["year", "monitor_policy"]).where("identity_id", "=", id).executeTakeFirstOrThrow();
    expect(series.year).toBe(1994);
    expect(JSON.parse(series.monitor_policy!)).toEqual({ seriesType: "standard", monitorMode: "lastSeason" });

    // re-running the sync adds nothing (idempotent on (season, episode))
    await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId: "1668", monitorMode: "all" }, { idempotencyKey: `series.sync-episodes:${id}:again` });
    const statuses = await waitJobs("series.sync-episodes");
    expect(statuses.every((s) => s === "succeeded")).toBe(true);
    const count = await dbCtx.handle.db.selectFrom("episodes").select((eb) => eb.fn.countAll<number>().as("n")).where("series_identity_id", "=", id).executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(5);
  });

  it("season and episode monitoring toggles cascade correctly; anime gets absolute numbers", async () => {
    const anime = await api("POST", "/series", { title: "Friends (anime numbering)", tmdbId: "1668", monitorMode: "all", seriesType: "anime" });
    // the same tmdb id already exists → the existing series is returned; use a fresh title-only add for the toggles
    expect([200, 201]).toContain(anime.statusCode);
    const { id } = anime.json<{ id: string }>();
    // absolute numbers on the synced series: regular seasons only, air order
    await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId: "1668", monitorMode: "all" }, { idempotencyKey: `series.sync-episodes:${id}:anime` });
    await dbCtx.handle.db.updateTable("series").set({ monitor_policy: JSON.stringify({ seriesType: "anime", monitorMode: "all" }) }).where("identity_id", "=", id).execute();
    await new Promise((r) => setTimeout(r, 300));
    const { SeriesRepository } = await import("@mediarr/domain");
    const repo = new SeriesRepository(dbCtx.handle.db);
    await repo.assignAbsoluteNumbers(id);
    const eps = await dbCtx.handle.db.selectFrom("episodes").select(["season_number", "episode_number", "absolute_number", "identity_id"]).where("series_identity_id", "=", id).orderBy("season_number").orderBy("episode_number").execute();
    expect(eps.map((e) => [e.season_number, e.episode_number, e.absolute_number])).toEqual([
      [0, 1, null],
      [1, 1, 1],
      [1, 2, 2],
      [2, 1, 3],
      [2, 2, 4],
    ]);

    const season = await api("PATCH", `/series/${id}/seasons/1`, { monitored: false });
    expect(season.statusCode).toBe(200);
    expect(season.json()).toMatchObject({ ok: true, monitored: false, episodes: 2 });
    const rows = await dbCtx.handle.db.selectFrom("episodes").select(["season_number", "monitored"]).where("series_identity_id", "=", id).where("season_number", "=", 1).execute();
    expect(rows.every((r) => r.monitored === 0)).toBe(true);
    const ep = eps.find((e) => e.season_number === 1 && e.episode_number === 2)!;
    expect((await api("PATCH", `/series/${id}/episodes/${ep.identity_id}`, { monitored: true })).statusCode).toBe(200);
    const after = await dbCtx.handle.db.selectFrom("episodes").select(["episode_number", "monitored"]).where("series_identity_id", "=", id).where("season_number", "=", 1).orderBy("episode_number").execute();
    expect(after.map((r) => r.monitored)).toEqual([0, 1]);
    expect((await api("PATCH", `/series/${id}`, { monitored: false })).statusCode).toBe(200);
    const detail = await api("GET", `/series/${id}`);
    expect(detail.json<{ monitored: boolean; seasons: { seasonNumber: number; monitored: boolean }[] }>()).toMatchObject({ monitored: false });
    expect((await api("PATCH", `/series/${id}/seasons/9`, { monitored: true })).statusCode).toBe(404);
    expect((await api("PATCH", `/series/${id}/episodes/nope`, { monitored: true })).statusCode).toBe(404);
  });

  it("periodically discovers episodes and refreshes metadata while preserving locks and monitoring", async () => {
    const db = dbCtx.handle.db;
    const alias = await db.selectFrom("external_aliases").select("identity_id").where("provider", "=", "tmdb").where("namespace", "=", "series").where("value", "=", "1668").executeTakeFirstOrThrow();
    const id = alias.identity_id;
    const episodes = await db.selectFrom("episodes").selectAll().where("series_identity_id", "=", id).where("season_number", "=", 1).orderBy("episode_number").execute();
    const { MetadataRepository } = await import("@mediarr/domain");
    const metadata = new MetadataRepository(db);
    await metadata.setField(episodes[0]!.identity_id, "title", "My locked title", { provider: "manual" });
    refreshedEpisodes = true;
    await db.updateTable("jobs").set({ queued_at: "2000-01-01T00:00:00.000Z" }).where("type", "=", "series.sync-episodes").where("status", "=", "succeeded").execute();
    await runtime.engine.enqueue("series.refresh-sweep", null);
    expect(await waitJobs("series.refresh-sweep")).toEqual(["succeeded"]);
    expect((await waitJobs("series.sync-episodes")).every((status) => status === "succeeded")).toBe(true);
    const after = await db.selectFrom("episodes").selectAll().where("series_identity_id", "=", id).where("season_number", "=", 1).orderBy("episode_number").execute();
    expect(after).toHaveLength(3);
    expect(after[0]).toMatchObject({ identity_id: episodes[0]!.identity_id, title: "My locked title", air_date: "1994-09-23", monitored: episodes[0]!.monitored, absolute_number: episodes[0]!.absolute_number });
    expect(after[1]).toMatchObject({ identity_id: episodes[1]!.identity_id, monitored: episodes[1]!.monitored });
    expect(after[2]).toMatchObject({ title: "Newly announced episode", monitored: 0 });
    expect((await metadata.getCandidates(episodes[0]!.identity_id, "title"))[0]?.value).toBe("Corrected pilot");
    const beforeCount = await db.selectFrom("jobs").select("id").where("type", "=", "series.sync-episodes").execute();
    await runtime.engine.enqueue("series.refresh-sweep", null);
    expect((await waitJobs("series.refresh-sweep")).every((status) => status === "succeeded")).toBe(true);
    expect(await db.selectFrom("jobs").select("id").where("type", "=", "series.sync-episodes").execute()).toHaveLength(beforeCount.length);
    expect(await db.selectFrom("job_schedules").select("job_type").where("name", "=", "series-refresh-sweep").executeTakeFirst()).toEqual({ job_type: "series.refresh-sweep" });
  });

  it("bulk monitor/unmonitor updates only the given ids and reports counts", async () => {
    const a = (await api("POST", "/movies", { title: "Bulk A" })).json<{ id: string }>().id;
    const b = (await api("POST", "/movies", { title: "Bulk B" })).json<{ id: string }>().id;
    const res = await api("POST", "/movies/bulk", { ids: [a, b, "missing"], action: "unmonitor" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, action: "unmonitor", requested: 3, updated: 2 });
    const rows = await dbCtx.handle.db.selectFrom("movies").select(["identity_id", "monitored"]).where("identity_id", "in", [a, b]).execute();
    expect(rows.every((r) => r.monitored === 0)).toBe(true);
    expect((await api("POST", "/movies/bulk", { ids: [], action: "monitor" })).statusCode).toBe(400);
    const s1 = (await api("POST", "/series", { title: "Bulk S" })).json<{ id: string }>().id;
    expect((await api("POST", "/series/bulk", { ids: [s1], action: "unmonitor" })).json()).toMatchObject({ updated: 1 });
  });

  it("holds a missing TMDB entry for review and monitors only future episodes when it returns", async () => {
    const db = dbCtx.handle.db;
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    const res = await api("POST", "/series", { title: "Friends (future)", tmdbId: "99999", monitorMode: "future" });
    expect(res.statusCode).toBe(201);
    const { id } = res.json<{ id: string }>();
    const jobs = () => db.selectFrom("jobs").select(["status", "attempt", "result"])
      .where("resource_ref", "=", `series:${id}`).where("type", "=", "series.sync-episodes").execute();
    const incidents = () => db.selectFrom("attention_incidents").select(["state", "title"])
      .where("fingerprint", "=", `series-identity-review:${id}`).execute();
    const episodes = () => db.selectFrom("episodes").select(["air_date", "monitored"])
      .where("series_identity_id", "=", id).execute();
    await expect.poll(async () => (await jobs())[0]?.status, { timeout: 5000 }).toBe("succeeded");
    const held = await jobs();
    expect(held).toHaveLength(1);
    expect(held[0]!.attempt).toBe(1);
    expect(JSON.parse(held[0]!.result!)).toEqual({ held: "tmdb entry missing" });
    expect(await incidents()).toEqual([{ state: "open", title: expect.stringContaining("not found on TMDB") }]);
    expect(await episodes()).toEqual([]);

    fixtureSeriesIds.add("99999");
    try {
      const jobId = await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId: "99999" },
        { resourceRef: `series:${id}`, maxAttempts: 1 });
      await expect.poll(async () =>
        (await db.selectFrom("jobs").select("status").where("id", "=", jobId).executeTakeFirst())?.status,
        { timeout: 5000 }
      ).toBe("succeeded");
      expect(await incidents()).toEqual([expect.objectContaining({ state: "resolved" })]);
      const rows = await episodes();
      expect(rows).toContainEqual({ air_date: "2099-01-01", monitored: 1 });
      expect(rows).toContainEqual({ air_date: "1994-09-29", monitored: 0 });
      for (const row of rows) expect(row.monitored).toBe(row.air_date?.startsWith("2099-") ? 1 : 0);
    } finally {
      fixtureSeriesIds.delete("99999");
    }
  });

  it("structural sync preserves a manual-null year and a preselected provider year", async () => {
    const { MetadataRepository } = await import("@mediarr/domain");
    const db = dbCtx.handle.db;
    const metadata = new MetadataRepository(db);
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    for (const source of ["manual", "tvdb"]) {
      const { id, tmdbId } = await boundFixtureSeries(`Protected ${source} year`);
      const expectedYear = source === "manual" ? null : 1995;
      await metadata.setField(id, "year", expectedYear, { provider: source });
      const before = await metadata.getField(id, "year");
      const jobId = await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId, monitorMode: "none" }, { idempotencyKey: `metadata-edit-year:${id}` });
      const deadline = Date.now() + 5_000;
      let status: string | undefined;
      while (Date.now() < deadline) {
        status = (await db.selectFrom("jobs").select("status").where("id", "=", jobId).executeTakeFirst())?.status;
        if (status === "succeeded" || status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(status).toBe("succeeded");
      expect((await new FixtureSeriesRepository(db).get(id))!.year).toBe(expectedYear);
      expect(await metadata.getField(id, "year")).toEqual(before);
    }
  });

  it("holds a refused episode provider binding and still refreshes the aired catalog", async () => {
    const db = dbCtx.handle.db;
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    const { id, tmdbId } = await boundFixtureSeries("Renumbered provider fixture");
    const runSync = async (key: string) => {
      const jobId = await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId, monitorMode: "none" }, { idempotencyKey: key });
      const deadline = Date.now() + 10_000;
      for (;;) {
        const job = await db.selectFrom("jobs").select(["status", "result", "error"]).where("id", "=", jobId).executeTakeFirstOrThrow();
        if (job.status === "succeeded" || job.status === "failed" || Date.now() > deadline) return job;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    };
    expect((await runSync(`renumbered-first:${id}`)).status).toBe("succeeded");
    const episode = (season: number, number: number) => db.selectFrom("episodes").select(["identity_id", "title"])
      .where("series_identity_id", "=", id).where("season_number", "=", season).where("episode_number", "=", number)
      .executeTakeFirstOrThrow();
    const first = await episode(1, 1), second = await episode(1, 2);
    // TMDB renumbered S01E01: the stored provider episode id no longer matches the coordinate.
    await db.updateTable("external_aliases").set({ value: "1" })
      .where("identity_id", "=", first.identity_id).where("provider", "=", "tmdb").where("namespace", "=", "episode").execute();
    await db.updateTable("episodes").set({ title: "Stale title" }).where("identity_id", "=", second.identity_id).execute();

    const job = await runSync(`renumbered-second:${id}`);
    expect(job.status).toBe("succeeded");
    expect(JSON.parse(job.result!)).toMatchObject({ providerBindingsHeld: { "episode-provider-identity-changed": 1 } });
    expect((await episode(1, 2)).title).toBe("The One with the Sonogram");
    expect((await db.selectFrom("external_aliases").select("value").where("identity_id", "=", first.identity_id)
      .where("provider", "=", "tmdb").where("namespace", "=", "episode").executeTakeFirstOrThrow()).value).toBe("1");
  });

  it("uses an edited sync preference for new rows while retaining explicit season and episode choices", async () => {
    const { SeriesRepository } = await import("@mediarr/domain");
    const db = dbCtx.handle.db;
    const repo = new SeriesRepository(db);
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    const { id, tmdbId } = await boundFixtureSeries("Stored preference fixture");
    await repo.addSeason(id, 1, false);
    await repo.addSeason(id, 2, true);
    const manualOn = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1, title: "Manual on", monitored: true });
    const manualOff = await repo.addEpisode(id, { seasonNumber: 2, episodeNumber: 1, title: "Manual off", monitored: false });
    await db.updateTable("series").set({ monitored: 0 }).where("identity_id", "=", id).execute();
    const beforeJobs = await db.selectFrom("jobs").select("id").orderBy("id").execute();
    const review = await api("GET", `/library/series/${id}/options`);
    expect(review.statusCode).toBe(200);
    const saved = await api("PUT", `/library/series/${id}/options`, {
      expectedRevision: review.json().revision, seriesType: "standard", storedMonitorMode: "future",
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await db.selectFrom("jobs").select("id").orderBy("id").execute()).toEqual(beforeJobs);
    preferenceSeason = true;
    try {
      const jobId = await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId, monitorMode: "none" }, { idempotencyKey: `edited-preference:${id}` });
      const deadline = Date.now() + 5_000;
      let status: string | undefined;
      while (Date.now() < deadline) {
        status = (await db.selectFrom("jobs").select("status").where("id", "=", jobId).executeTakeFirst())?.status;
        if (status === "succeeded" || status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(status).toBe("succeeded");
      const episodes = await db.selectFrom("episodes").select(["identity_id", "season_number", "episode_number", "monitored"]).where("series_identity_id", "=", id).execute();
      expect(episodes.find((e) => e.identity_id === manualOn)?.monitored).toBe(1);
      expect(episodes.find((e) => e.identity_id === manualOff)?.monitored).toBe(0);
      expect(episodes.find((e) => e.season_number === 1 && e.episode_number === 2)?.monitored).toBe(0);
      expect(episodes.find((e) => e.season_number === 2 && e.episode_number === 2)?.monitored).toBe(1);
      expect(episodes.find((e) => e.season_number === 3 && e.episode_number === 1)?.monitored).toBe(0);
      expect(episodes.find((e) => e.season_number === 3 && e.episode_number === 2)?.monitored).toBe(1);
      const seasons = await db.selectFrom("seasons").select(["season_number", "monitored"]).where("series_identity_id", "=", id).orderBy("season_number").execute();
      expect(seasons.map((s) => [s.season_number, s.monitored])).toEqual([[0, 0], [1, 0], [2, 1], [3, 1]]);
      expect((await db.selectFrom("series").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow()).monitored).toBe(0);
    } finally { preferenceSeason = false; }
  });

  // Ledger #269 G4: Sonarr's pilot / recent / existing modes and the independent specials toggle
  // decide new rows during the structure sync (the stub serves S01E03 "2099-02-01" by now).
  it.each([
    ["pilot", true, { "0x1": 1, "1x1": 1, "1x2": 0, "1x3": 0, "2x1": 0, "2x2": 0 }, [[0, 1], [1, 1], [2, 0]]],
    ["recent", false, { "0x1": 0, "1x1": 0, "1x2": 0, "1x3": 1, "2x1": 0, "2x2": 1 }, [[0, 0], [1, 1], [2, 1]]],
    ["existing", false, { "0x1": 0, "1x1": 0, "1x2": 0, "1x3": 0, "2x1": 0, "2x2": 0 }, [[0, 0], [1, 0], [2, 0]]],
  ] as const)("syncs new rows under '%s' (specials %s)", async (mode, specials, episodes, seasons) => {
    const db = dbCtx.handle.db;
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    const { id, tmdbId } = await boundFixtureSeries(`Sonarr ${mode} fixture`);
    await db.updateTable("series").set({ monitor_policy: JSON.stringify({ seriesType: "standard", monitorMode: mode, ...(specials ? { monitorSpecials: true } : {}) }) }).where("identity_id", "=", id).execute();
    const jobId = await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId, monitorMode: "all" }, { idempotencyKey: `sonarr-mode:${mode}:${id}` });
    const deadline = Date.now() + 5_000;
    let status: string | undefined;
    while (Date.now() < deadline) {
      status = (await db.selectFrom("jobs").select("status").where("id", "=", jobId).executeTakeFirst())?.status;
      if (status === "succeeded" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(status).toBe("succeeded");
    const rows = await db.selectFrom("episodes").select(["season_number", "episode_number", "monitored"]).where("series_identity_id", "=", id).execute();
    expect(Object.fromEntries(rows.map((r) => [`${r.season_number}x${r.episode_number}`, r.monitored]))).toEqual(episodes);
    const flags = await db.selectFrom("seasons").select(["season_number", "monitored"]).where("series_identity_id", "=", id).orderBy("season_number").execute();
    expect(flags.map((s) => [s.season_number, s.monitored])).toEqual(seasons);
  });

  it("keeps the future air-date gate for a new special in an existing monitored season 0", async () => {
    const { SeriesRepository } = await import("@mediarr/domain");
    const db = dbCtx.handle.db;
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    const repo = new SeriesRepository(db);
    const { id, tmdbId } = await boundFixtureSeries("Future specials regression");
    await repo.addSeason(id, 0, true);
    await repo.addSeason(id, 1, true);
    await db.updateTable("series").set({ monitor_policy: JSON.stringify({ seriesType: "standard", monitorMode: "future" }) }).where("identity_id", "=", id).execute();
    const jobId = await runtime.engine.enqueue("series.sync-episodes", { seriesId: id, tmdbId, monitorMode: "future" }, { idempotencyKey: `future-specials:${id}` });
    const deadline = Date.now() + 5_000;
    let status: string | undefined;
    while (Date.now() < deadline) {
      status = (await db.selectFrom("jobs").select("status").where("id", "=", jobId).executeTakeFirst())?.status;
      if (status === "succeeded" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(status).toBe("succeeded");
    const rows = await db.selectFrom("episodes").select(["season_number", "episode_number", "monitored"]).where("series_identity_id", "=", id).execute();
    // The 1995 special appears in the monitored season 0 but has aired: it stays unmonitored.
    expect(rows.find((r) => r.season_number === 0 && r.episode_number === 1)?.monitored).toBe(0);
    expect(rows.find((r) => r.season_number === 1 && r.episode_number === 3)?.monitored).toBe(1);
  });

  it("stores the specials toggle with the add and rejects an unknown mode", async () => {
    const res = await api("POST", "/series", { title: "Specials on add", monitorMode: "pilot", monitorSpecials: true });
    expect(res.statusCode, res.body).toBe(201);
    const row = await dbCtx.handle.db.selectFrom("series").select("monitor_policy").where("identity_id", "=", res.json<{ id: string }>().id).executeTakeFirstOrThrow();
    expect(JSON.parse(row.monitor_policy!)).toEqual({ seriesType: "standard", monitorMode: "pilot", monitorSpecials: true });
    expect((await api("POST", "/series", { title: "Bad mode", monitorMode: "latestSeason" })).statusCode).toBe(400);
    // "existing" cannot be chosen at add: no files are bound yet.
    const existing = await api("POST", "/series", { title: "Existing on add", monitorMode: "existing" });
    expect(existing.statusCode).toBe(400);
    expect(existing.body).toMatch(/Reapply monitoring/);
  });
});

it.each([true, false])("syncs a weak TMDB link only when the exact TVDB reference agrees (%s)", async (agrees) => {
  const db = dbCtx.handle.db;
  const fixture = await boundFixtureSeries("Cross-referenced synthetic series");
  const identities = new IdentityRepository(db);
  const tvdbId = agrees ? "750001" : "750002";
  await identities.setExternalAlias(fixture.id, {
    provider: "tvdb", namespace: "series", value: tvdbId,
  });
  await identities.setExternalAlias(fixture.id, {
    provider: "tmdb", namespace: "series", value: fixture.tmdbId, confidence: 0.8,
  });
  tvdbByTmdb.set(fixture.tmdbId, { id: tvdbId, responseId: agrees ? tvdbId : "750009" });
  await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
  const jobId = await runtime.engine.enqueue("series.sync-episodes",
    { seriesId: fixture.id, tmdbId: fixture.tmdbId },
    { resourceRef: `series:${fixture.id}`, maxAttempts: 1 }
  );
  await expect.poll(async () =>
    (await db.selectFrom("jobs").select("status").where("id", "=", jobId).executeTakeFirst())?.status,
    { timeout: 10000 }
  ).toBe("succeeded");
  // A contradicted title match is held for review in Attention instead of failing every hour.
  const incident = await db.selectFrom("attention_incidents").select(["state", "title"])
    .where("fingerprint", "=", `series-identity-review:${fixture.id}`).executeTakeFirst();
  if (agrees) expect(incident).toBeUndefined();
  else expect(incident).toMatchObject({ state: "open", title: expect.stringContaining("TMDB match needs review") });
  const alias = await db.selectFrom("external_aliases").select(["value", "confidence"])
    .where("identity_id", "=", fixture.id).where("provider", "=", "tmdb").executeTakeFirstOrThrow();
  expect(alias).toEqual({ value: fixture.tmdbId, confidence: agrees ? 0.95 : 0.8 });
  const seasonCount = await db.selectFrom("seasons").select(db.fn.countAll().as("count"))
    .where("series_identity_id", "=", fixture.id).executeTakeFirstOrThrow();
  expect(Number(seasonCount.count)).toBe(agrees ? 3 : 0);
});

// An outage activates the shared provider cooldown. Exercise it after the healthy flows.
it("keeps the future policy and retries a transient provider outage", async () => {
  await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
  const res = await api("POST", "/series", { title: "Temporary outage", tmdbId: "99998", monitorMode: "future" });
  expect(res.statusCode).toBe(201);
  const { id } = res.json<{ id: string }>();
  const deadline = Date.now() + 5_000;
  let job: { status: string; error: string | null; attempt: number } | undefined;
  while (Date.now() < deadline) {
    job = await dbCtx.handle.db.selectFrom("jobs").select(["status", "error", "attempt"]).where("resource_ref", "=", `series:${id}`).where("type", "=", "series.sync-episodes").executeTakeFirst();
    if (job && job.attempt >= 1 && job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 40));
  }
  expect(job?.status).toBe("queued");
  expect(job?.attempt).toBeGreaterThanOrEqual(1);
  const series = await dbCtx.handle.db.selectFrom("series").select(["monitor_policy"]).where("identity_id", "=", id).executeTakeFirstOrThrow();
  expect(JSON.parse(series.monitor_policy!)).toMatchObject({ monitorMode: "future" });
});
