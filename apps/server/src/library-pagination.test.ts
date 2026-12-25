import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { containingRoot } from "./routes/library.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * R15 — large-library read paths must paginate at the DATABASE, not load the whole library into
 * memory and slice. These tests prove /movies and /series honor limit/offset and report an accurate
 * total without depending on the full result set being materialized.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-libpag-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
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
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  const movies = new MovieRepository(dbCtx.handle.db);
  const series = new SeriesRepository(dbCtx.handle.db);
  for (let i = 0; i < 25; i++)
    await movies.create({
      title: `Movie ${String(i).padStart(2, "0")}`,
      year: 2000 + i,
      monitored: i % 5 !== 0,
    });
  for (let i = 0; i < 25; i++)
    await series.create({
      title: `Series ${String(i).padStart(2, "0")}`,
      year: 2000 + i,
      monitored: i % 5 !== 0,
    });
  // P0D fixtures: "Movie 07" has a present file, "Movie 08" a file that went missing;
  // "Series 03" has one episode with a present file.
  const db = dbCtx.handle.db;
  const now = new Date().toISOString();
  const byTitle = async (table: "movies" | "series", title: string) =>
    (
      await db
        .selectFrom(table)
        .select("identity_id")
        .where("title", "=", title)
        .executeTakeFirstOrThrow()
    ).identity_id;
  const asset = async (id: string, filePath: string, missing: string | null) =>
    db
      .insertInto("file_assets")
      .values({
        id,
        path: filePath,
        size_bytes: 1,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: missing,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
  for (const [title, assetId, missing] of [
    ["Movie 07", "asset-07", null],
    ["Movie 08", "asset-08", now],
  ] as const) {
    const mid = await byTitle("movies", title);
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", mid)
      .executeTakeFirstOrThrow();
    await asset(assetId, `/Films/${title}/${title}.mkv`, missing);
    await db
      .insertInto("movie_edition_files")
      .values({ edition_id: edition.id, file_asset_id: assetId })
      .execute();
  }
  const sid = await byTitle("series", "Series 03");
  await series.addSeason(sid, 1, true);
  const ep = await series.addEpisode(sid, {
    seasonNumber: 1,
    episodeNumber: 1,
    monitored: true,
    airDate: "2020-01-01",
  });
  await series.addEpisode(sid, {
    seasonNumber: 1,
    episodeNumber: 2,
    monitored: true,
    airDate: "2020-01-02",
  });
  await asset("asset-s03", "/Series/Series 03/S01E01.mkv", null);
  await db
    .insertInto("episode_file_mappings")
    .values({ episode_identity_id: ep, file_asset_id: "asset-s03" })
    .execute();
  const sid04 = await byTitle("series", "Series 04");
  await series.addSeason(sid04, 1, true);
  await series.addEpisode(sid04, {
    seasonNumber: 1,
    episodeNumber: 1,
    monitored: true,
    airDate: "2020-01-01",
  });
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("library pagination (R15)", () => {
  it("/movies paginates by limit/offset and reports the full total", async () => {
    const p1 = (
      await app.inject({
        method: "GET",
        url: "/api/v1/movies?limit=10&offset=0",
        headers: { cookie },
      })
    ).json() as { movies: { title: string }[]; total: number };
    expect(p1.movies).toHaveLength(10);
    expect(p1.total).toBe(25);
    expect(p1.movies[0]!.title).toBe("Movie 00"); // sorted, first page

    const p3 = (
      await app.inject({
        method: "GET",
        url: "/api/v1/movies?limit=10&offset=20",
        headers: { cookie },
      })
    ).json() as { movies: { title: string }[]; total: number };
    expect(p3.movies).toHaveLength(5); // last partial page
    expect(p3.total).toBe(25);
    expect(p3.movies[0]!.title).toBe("Movie 20");
    // the two pages are disjoint (real DB paging, not a re-sliced full load)
    expect(p1.movies.map((m) => m.title)).not.toContain("Movie 20");
  });

  it("/series paginates by limit/offset and reports the full total", async () => {
    const p1 = (
      await app.inject({
        method: "GET",
        url: "/api/v1/series?limit=10&offset=0",
        headers: { cookie },
      })
    ).json() as { series: { title: string }[]; total: number };
    expect(p1.series).toHaveLength(10);
    expect(p1.total).toBe(25);
    const p2 = (
      await app.inject({
        method: "GET",
        url: "/api/v1/series?limit=10&offset=10",
        headers: { cookie },
      })
    ).json() as { series: { title: string }[] };
    expect(p2.series[0]!.title).toBe("Series 10");
  });
});

describe("movie table columns (FS014)", () => {
  it("adds quality, setup, root folder and added date to each row", async () => {
    const db = dbCtx.handle.db;
    const now = new Date().toISOString();
    await db.updateTable("file_assets").set({ import_quality: "Bluray-1080p" }).where("id", "=", "asset-07").execute();
    await db
      .insertInto("root_folders")
      .values({ id: "root-films", domain: "movie", path: "/Films", label: "Films", created_at: now })
      .execute();
    const body = (
      await app.inject({ method: "GET", url: "/api/v1/movies?q=Movie%2007", headers: { cookie } })
    ).json() as {
      movies: { quality: string | null; rootFolder: string | null; addedAt: string; profileName: string | null }[];
    };
    expect(body.movies[0]).toMatchObject({ quality: "Bluray-1080p", rootFolder: "/Films" });
    expect(typeof body.movies[0]!.addedAt).toBe("string");
    expect("profileName" in body.movies[0]!).toBe(true);
    await db.deleteFrom("root_folders").where("id", "=", "root-films").execute();
  });

  it("FS008: adds the enriched runtime to a row only when enrichment has one", async () => {
    const db = dbCtx.handle.db;
    const id = (
      await db.selectFrom("movies").select("identity_id").where("title", "=", "Movie 09").executeTakeFirstOrThrow()
    ).identity_id;
    const now = new Date().toISOString();
    await db
      .insertInto("metadata_fields")
      .values({
        identity_id: id,
        field: "runtime",
        value: JSON.stringify(154.6),
        source_provider: "tmdb",
        source_id: null,
        fetched_at: now,
        confidence: 0.9,
        locked: 0,
        locked_at: null,
        stale: 0,
      })
      .execute();
    const body = (
      await app.inject({ method: "GET", url: "/api/v1/movies?q=Movie%200&limit=50", headers: { cookie } })
    ).json() as { movies: { title: string; runtimeMinutes?: number }[] };
    expect(body.movies.find((m) => m.title === "Movie 09")?.runtimeMinutes).toBe(155);
    expect("runtimeMinutes" in body.movies.find((m) => m.title === "Movie 08")!).toBe(false);
    await db.deleteFrom("metadata_fields").where("identity_id", "=", id).where("field", "=", "runtime").execute();
  });

  it("matches the longest containing root and never a sibling prefix", () => {
    expect(containingRoot("/media/films/A/a.mkv", ["/media", "/media/films"])).toBe("/media/films");
    expect(containingRoot("/media/films2/a.mkv", ["/media/films"])).toBeNull();
    expect(containingRoot("D:\\Films\\A\\a.mkv", ["D:/Films/"])).toBe("D:/Films/");
    expect(containingRoot(null, ["/media"])).toBeNull();
  });
});

describe("library listing — search, filter, sort (P0D)", () => {
  const get = async (url: string) =>
    (await app.inject({ method: "GET", url, headers: { cookie } })).json() as {
      movies?: { title: string; hasFile: boolean; monitored: boolean }[];
      series?: { title: string; episodeCount: number; episodeFileCount: number }[];
      total: number;
      filteredTotal: number;
      limit: number;
    };

  it("defaults to a bounded page and reports total vs filteredTotal", async () => {
    const body = await get("/api/v1/movies");
    expect(body.limit).toBe(100);
    expect(body.total).toBe(25);
    expect(body.filteredTotal).toBe(25);
    const capped = await app.inject({
      method: "GET",
      url: "/api/v1/movies?limit=5000",
      headers: { cookie },
    });
    expect(capped.statusCode).toBe(400); // no client can ask for "everything"
  });

  it("searches by title in SQL, case-insensitively, with LIKE metacharacters escaped", async () => {
    const body = await get("/api/v1/movies?q=movie%2007");
    expect(body.movies!.map((m) => m.title)).toEqual(["Movie 07"]);
    expect(body.filteredTotal).toBe(1);
    expect(body.total).toBe(25);
    expect((await get("/api/v1/movies?q=%25")).filteredTotal).toBe(0); // literal percent, not wildcard
    expect((await get("/api/v1/series?q=SERIES%201")).filteredTotal).toBe(10); // Series 10..19
    expect((await get("/api/v1/movies?q=_")).filteredTotal).toBe(0); // literal underscore (ESCAPE)
    expect((await get("/api/v1/movies?q=%5C")).filteredTotal).toBe(0); // literal backslash
  });

  it("FS023: finds a title by its Dutch or alternative title from enrichment", async () => {
    const db = dbCtx.handle.db;
    const id = (
      await db.selectFrom("movies").select("identity_id").where("title", "=", "Movie 05").executeTakeFirstOrThrow()
    ).identity_id;
    const now = new Date().toISOString();
    const field = (name: string, value: unknown) => ({
      identity_id: id, field: name, value: JSON.stringify(value), source_provider: "tmdb", source_id: null,
      fetched_at: now, confidence: 0.9, locked: 0, locked_at: null, stale: 0,
    });
    await db.insertInto("metadata_fields").values([field("titleNl", "Spoorloos"), field("alternateTitles", ["De Verdwijning"])]).execute();
    try {
      expect((await get("/api/v1/movies?q=spoorloos")).filteredTotal).toBe(1);
      expect((await get("/api/v1/movies?q=verdwijning")).filteredTotal).toBe(1);
      expect((await get("/api/v1/movies?q=runtime")).filteredTotal).toBe(0); // a field name is not a title
    } finally {
      await db.deleteFrom("metadata_fields").where("identity_id", "=", id).where("field", "in", ["titleNl", "alternateTitles"]).execute();
    }
  });
  it("D11: matches a legacy mixed-case sort_title case-insensitively", async () => {
    const db = dbCtx.handle.db;
    const row = await db
      .selectFrom("movies")
      .select(["identity_id", "sort_title"])
      .where("title", "=", "Movie 07")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("movies")
      .set({ sort_title: "MOVIE 07 Legacy" })
      .where("identity_id", "=", row.identity_id)
      .execute();
    try {
      expect((await get("/api/v1/movies?q=movie%2007%20legacy")).filteredTotal).toBe(1);
    } finally {
      await db
        .updateTable("movies")
        .set({ sort_title: row.sort_title })
        .where("identity_id", "=", row.identity_id)
        .execute();
    }
  });

  it("filters missing/available from file truth (present files only) and monitored state", async () => {
    const available = await get("/api/v1/movies?filter=available");
    expect(available.movies!.map((m) => m.title)).toEqual(["Movie 07"]); // Movie 08's file is missing
    const missing = await get("/api/v1/movies?filter=missing");
    expect(missing.filteredTotal).toBe(19); // 20 monitored minus Movie 07 (unmonitored: 00,05,10,15,20)
    expect(missing.movies!.every((m) => m.monitored && !m.hasFile)).toBe(true);
    expect((await get("/api/v1/movies?filter=unmonitored")).filteredTotal).toBe(5);
    const seriesAvailable = await get("/api/v1/series?filter=available");
    expect(seriesAvailable.filteredTotal).toBe(0);
    const seriesMissing = await get("/api/v1/series?filter=missing");
    expect(seriesMissing.filteredTotal).toBe(2);
    expect(seriesMissing.series!.map((s) => s.title)).toEqual(["Series 03", "Series 04"]);
    expect(seriesMissing.series![0]).toMatchObject({
      desiredEpisodeCount: 2,
      completeEpisodeCount: 1,
      missingEpisodeCount: 1,
    });
    const secondPage = await get("/api/v1/series?filter=missing&limit=1&offset=1");
    expect(secondPage.filteredTotal).toBe(2);
    expect(secondPage.series!.map((s) => s.title)).toEqual(["Series 04"]);
    // The reused missing set and first-page summary follow any write at once, API or not.
    const db = dbCtx.handle.db;
    await db.updateTable("series").set({ monitored: 0 }).where("title", "=", "Series 03").execute();
    try {
      const afterWrite = (await get("/api/v1/series?filter=missing")) as typeof seriesMissing & { filterCounts?: Record<string, number> };
      expect(afterWrite.series!.map((s) => s.title)).toEqual(["Series 04"]);
      expect(afterWrite.filterCounts).toMatchObject({ missing: 1 });
    } finally {
      await db.updateTable("series").set({ monitored: 1 }).where("title", "=", "Series 03").execute();
    }
    expect((await get("/api/v1/series?filter=missing")).filteredTotal).toBe(2);
    // VI118: the first page counts every state filter, so each option says what it would show
    const counts = (await get("/api/v1/movies?filter=all")) as { filterCounts?: Record<string, number> };
    expect(counts.filterCounts).toMatchObject({ available: 1, missing: 19, unmonitored: 5, monitored: 20 });
    expect((await get("/api/v1/series?filter=monitored")) as { filterCounts?: Record<string, number> }).toMatchObject({
      filterCounts: { missing: 2, available: 0, unmonitored: 5 },
    });
    expect((await get("/api/v1/movies?filter=all&offset=1")) as object).not.toHaveProperty("filterCounts");
    // AU perf (P3): small widgets ask for the cards only; the whole-library aggregates are left out
    for (const kind of ["movies", "series"] as const) {
      const light = (await get(`/api/v1/${kind}?limit=8&sort=added&order=desc&summary=0`)) as unknown as Record<string, unknown>;
      expect(light).not.toHaveProperty("filterCounts");
      expect(light).not.toHaveProperty("filteredSizeBytes");
      expect(light).not.toHaveProperty("qualityBuckets");
      expect((light[kind] as unknown[]).length).toBeGreaterThan(0);
      expect(light.total).toBe((await get(`/api/v1/${kind}?limit=8`)).total);
    }
  });

  it("filters and reports watch state from media-server play evidence (FE001/FE002)", async () => {
    const db = dbCtx.handle.db;
    const now = new Date().toISOString();
    const integrationId = "plex-watch";
    await db
      .insertInto("integrations")
      .values({
        id: integrationId,
        kind: "plex",
        name: "Plex",
        settings: "{}",
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const evidence = async (fileAssetId: string, played: boolean) => {
      const file = await db
        .selectFrom("file_assets")
        .select(["size_bytes", "mtime"])
        .where("id", "=", fileAssetId)
        .executeTakeFirstOrThrow();
      await db
        .insertInto("media_server_play_states")
        .values({
          integration_id: integrationId,
          file_asset_id: fileAssetId,
          played: played ? 1 : 0,
          last_played_at: null,
          observed_at: now,
          file_size_bytes: file.size_bytes,
          file_mtime: file.mtime,
        })
        .execute();
    };
    try {
      await evidence("asset-07", true);
      await evidence("asset-s03", true);
      const watched = (await app.inject({
        method: "GET",
        url: "/api/v1/movies?filter=watched",
        headers: { cookie },
      })).json() as { movies: { title: string; watchState?: string }[]; filteredTotal: number };
      expect(watched.filteredTotal).toBe(1);
      expect(watched.movies[0]).toMatchObject({ title: "Movie 07", watchState: "watched" });
      expect((await get("/api/v1/movies?filter=unwatched")).filteredTotal).toBe(0);
      // Series 03 has two episodes but only one file: every episode with a file is played
      const series = (await app.inject({
        method: "GET",
        url: "/api/v1/series?filter=watched",
        headers: { cookie },
      })).json() as {
        series: { title: string; watchState?: string; watchedEpisodeCount?: number }[];
      };
      expect(series.series).toEqual([
        expect.objectContaining({ title: "Series 03", watchState: "watched", watchedEpisodeCount: 1 }),
      ]);
      expect((await get("/api/v1/series?filter=partial")).filteredTotal).toBe(0);
      const plain = await get("/api/v1/movies?q=movie%2001");
      expect(plain.movies![0]).not.toHaveProperty("watchState");
    } finally {
      await db.deleteFrom("media_server_play_states").execute();
      await db.deleteFrom("integrations").where("id", "=", integrationId).execute();
    }
  });

  it("returns the same desired episode counts on series detail", async () => {
    const id = (
      await dbCtx.handle.db
        .selectFrom("series")
        .select("identity_id")
        .where("title", "=", "Series 03")
        .executeTakeFirstOrThrow()
    ).identity_id;
    const detail = (
      await app.inject({ method: "GET", url: `/api/v1/series/${id}`, headers: { cookie } })
    ).json();
    expect(detail).toMatchObject({
      desiredEpisodeCount: 2,
      completeEpisodeCount: 1,
      missingEpisodeCount: 1,
    });
    expect(
      detail.seasons[0].episodes.map(
        (episode: { desiredState: { desired: boolean; missing: boolean } }) => episode.desiredState
      )
    ).toMatchObject([
      { desired: true, missing: false },
      { desired: true, missing: true },
    ]);
    // FS096: the series type comes from the stored monitor policy, null when none was stored
    expect(detail.seriesType).toBeNull();
    await dbCtx.handle.db
      .updateTable("series")
      .set({ monitor_policy: JSON.stringify({ seriesType: "anime", monitorMode: "all" }) })
      .where("identity_id", "=", id)
      .execute();
    const anime = (
      await app.inject({ method: "GET", url: `/api/v1/series/${id}`, headers: { cookie } })
    ).json();
    expect(anime.seriesType).toBe("anime");
    await dbCtx.handle.db.updateTable("series").set({ monitor_policy: null }).where("identity_id", "=", id).execute();
  });

  it("sorts by year descending and pages the sorted set", async () => {
    const p1 = await get("/api/v1/movies?sort=year&order=desc&limit=3");
    expect(p1.movies!.map((m) => m.title)).toEqual(["Movie 24", "Movie 23", "Movie 22"]);
    const p2 = await get("/api/v1/movies?sort=year&order=desc&limit=3&offset=3");
    expect(p2.movies!.map((m) => m.title)).toEqual(["Movie 21", "Movie 20", "Movie 19"]);
  });

  it("FS003/FS004: sorts by current quality and newest import, titles without one last", async () => {
    await dbCtx.handle.db.updateTable("file_assets").set({ import_quality: "Bluray-1080p" }).where("id", "=", "asset-07").execute();
    for (const order of ["desc", "asc"]) {
      const quality = await get(`/api/v1/movies?sort=quality&order=${order}&limit=2`);
      expect(quality.movies!.map((m) => m.title)).toEqual(["Movie 07", "Movie 00"]);
      const imported = await get(`/api/v1/movies?sort=imported&order=${order}&limit=2`);
      expect(imported.movies!.map((m) => m.title)).toEqual(["Movie 07", "Movie 00"]);
    }
    // FS016: the first page carries the byte total of the whole filtered set
    const total = (await get("/api/v1/movies?filter=available")) as { filteredSizeBytes?: number | null };
    expect(total.filteredSizeBytes).toEqual(expect.any(Number));
    expect((await get("/api/v1/movies?filter=available&offset=1")) as object).not.toHaveProperty("filteredSizeBytes");
    const series = await app.inject({ method: "GET", url: "/api/v1/series?sort=quality&order=desc&limit=1", headers: { cookie } });
    expect(series.statusCode, series.body).toBe(200);
    const seriesImported = await app.inject({ method: "GET", url: "/api/v1/series?sort=imported&order=desc&limit=1", headers: { cookie } });
    // FS015: each series row names its next airing (null when nothing is scheduled)
    for (const row of (await get("/api/v1/series?limit=5")).series as { nextAirDate?: string | null }[])
      expect(row).toHaveProperty("nextAirDate");
    expect(seriesImported.statusCode, seriesImported.body).toBe(200);
  });

  it("FS001: keeps not-yet-released movies out of Missing and lists them as Not yet out", async () => {
    const db = dbCtx.handle.db;
    const future = await new MovieRepository(db).create({
      title: "Movie Future",
      year: new Date().getUTCFullYear() + 2,
      monitored: true,
    });
    await db
      .updateTable("movies")
      .set({ status: "announced", minimum_availability: "released" })
      .where("identity_id", "=", future)
      .execute();
    const missing = await get("/api/v1/movies?filter=missing&limit=500");
    expect(missing.filteredTotal).toBe(19);
    expect(missing.movies!.map((m) => m.title)).not.toContain("Movie Future");
    const notYet = (await app.inject({
      method: "GET",
      url: "/api/v1/movies?filter=notyet",
      headers: { cookie },
    })).json() as { movies: { title: string; notYetAvailable?: unknown }[]; filteredTotal: number };
    expect(notYet.filteredTotal).toBe(1);
    expect(notYet.movies[0]).toMatchObject({ title: "Movie Future", notYetAvailable: { availableFrom: null } });
    const plain = await get("/api/v1/movies?q=movie%2001");
    expect(plain.movies![0]).not.toHaveProperty("notYetAvailable");
  });

  it("VI042: reports the resolution spread and filters on a tier", async () => {
    const first = (await app.inject({ method: "GET", url: "/api/v1/movies?limit=1", headers: { cookie } })).json() as {
      qualityBuckets?: Record<string, number>;
    };
    // FS014 above recorded Movie 07 as Bluray-1080p
    expect(first.qualityBuckets).toEqual({ "2160p": 0, "1080p": 1, "720p": 0, sd: 0 });
    const later = (await app.inject({ method: "GET", url: "/api/v1/movies?limit=1&offset=1", headers: { cookie } })).json();
    expect(later).not.toHaveProperty("qualityBuckets");
    const hd = await get("/api/v1/movies?filter=quality-1080p");
    expect(hd.movies!.map((m) => m.title)).toEqual(["Movie 07"]);
    expect((await get("/api/v1/movies?filter=quality-2160p")).filteredTotal).toBe(0);
    expect((await get("/api/v1/movies?filter=quality-sd")).filteredTotal).toBe(0);
  });
});
