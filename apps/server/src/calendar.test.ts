import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { ComicRepository } from "@mediarr/comics";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  CalendarService,
  renderIcs,
  validateRange,
  type CalendarEntry,
} from "./services/calendar.js";
import { issueToken } from "./services/tokens.js";

/**
 * Calendar (master TODO 061–075): every dated domain in ONE window, a truthful status per entry
 * (file evidence + monitoring, never a cosmetic label), explicit filters, a bounded range, and an
 * iCal feed that carries the same truth.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

const NOW = new Date("2026-03-15T12:00:00.000Z");
let seriesId: string;
let movieId: string;

async function seedFileAsset(id: string): Promise<void> {
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: `/Series/x/${id}.mkv`,
      size_bytes: 1,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    } as never)
    .execute();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-calendar-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 10_000,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: [] },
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
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  const db = dbCtx.handle.db;
  const series = new SeriesRepository(db);
  seriesId = await series.create({ title: "The Ledger", year: 2024, monitored: true });
  const aired = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "Aired, on disk",
    airDate: "2026-03-10",
  });
  await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 2,
    title: "Aired, missing",
    airDate: "2026-03-12",
  });
  await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 3,
    title: "Future",
    airDate: "2026-03-20",
  });
  await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 4,
    title: "Unmonitored",
    airDate: "2026-03-21",
    monitored: false,
  });
  await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 5,
    title: "Outside window",
    airDate: "2026-06-01",
  });
  await seedFileAsset("fa-ep1");
  await series.mapFileToEpisodes("fa-ep1", [aired]);

  const movies = new MovieRepository(db);
  movieId = await movies.create({ title: "Projector", year: 2026, monitored: true });
  const now = nowIso();
  await db
    .insertInto("metadata_fields")
    .values({
      identity_id: movieId,
      field: "availability",
      // TMDB shape: cinema (3) in two regions, digital (4) later — the calendar keeps one entry per type
      value: JSON.stringify([
        { region: "US", date: "2026-03-13T00:00:00.000Z", type: 3 },
        { region: "NL", date: "2026-03-19T00:00:00.000Z", type: 3 },
        { region: "US", date: "2026-04-02T00:00:00.000Z", type: 4 },
      ]),
      source_provider: "tmdb",
      source_id: null,
      fetched_at: now,
      confidence: 1,
      locked: 0,
      locked_at: null,
      stale: 0,
    } as never)
    .execute();

  // a podcast episode published late in the UTC evening carries its instant so the client can
  // bucket it by the viewer's local day
  await db
    .insertInto("media_identities")
    .values([
      { id: "show-1", kind: "podcast-show", created_at: now, updated_at: now },
      { id: "pod-ep-1", kind: "podcast-episode", created_at: now, updated_at: now },
    ] as never)
    .execute();
  await db
    .insertInto("podcast_shows")
    .values({
      identity_id: "show-1",
      title: "Night Cast",
      feed_url: "https://example.invalid/feed",
      author: null,
      description: null,
      image_url: null,
      language: null,
      monitored: 1,
      root_folder: null,
      retention_keep_recent: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute();
  await db
    .insertInto("podcast_episodes")
    .values({
      identity_id: "pod-ep-1",
      show_identity_id: "show-1",
      guid: "g1",
      title: "Late night",
      enclosure_url: null,
      enclosure_type: null,
      published_at: "2026-03-14T23:30:00.000Z",
      duration_seconds: null,
      season: null,
      episode: null,
      description: null,
      monitored: 1,
      wanted: 1,
      file_asset_id: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute();
}, 120_000);

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("calendar read model", () => {
  it("does not call an aired episode downloaded when its mapped FileAsset is missing", async () => {
    const db = dbCtx.handle.db;
    await db
      .updateTable("file_assets")
      .set({ missing_since: NOW.toISOString() })
      .where("id", "=", "fa-ep1")
      .execute();
    try {
      const result = await new CalendarService(db).entries(
        { start: "2026-03-01", end: "2026-03-31", domains: ["episode"] },
        NOW
      );
      expect(result.entries.find((e) => e.detail === "Aired, on disk")).toMatchObject({
        status: "missing",
        hasFile: false,
      });
    } finally {
      await db
        .updateTable("file_assets")
        .set({ missing_since: null })
        .where("id", "=", "fa-ep1")
        .execute();
    }
  });
  it("derives a truthful status per entry from file evidence, monitoring and the date", async () => {
    const svc = new CalendarService(dbCtx.handle.db);
    const result = await svc.entries({ start: "2026-03-01", end: "2026-03-31" }, NOW);
    const episodes = result.entries.filter((e) => e.domain === "episode");
    expect(episodes.map((e) => [e.detail, e.status, e.hasFile, e.monitored])).toEqual([
      ["Aired, on disk", "downloaded", true, true],
      ["Aired, missing", "missing", false, true],
      ["Future", "unaired", false, true],
      ["Unmonitored", "unmonitored", false, false],
    ]);
    expect(episodes[0]!.route).toBe(`/series/${seriesId}`);
    expect(episodes[0]!.title).toBe("The Ledger S01E01");
    // VI023: E01 opens the season; the season's last known episode closes it
    expect(episodes[0]!.milestone).toBe("premiere");
    expect(episodes[1]!.milestone).toBeUndefined();
    expect(result.entries.find((e) => e.detail === "Outside window")).toBeUndefined();
    expect(result.counts.byDomain.episode).toBe(4);
    expect(result.counts.byStatus.downloaded).toBe(1);
  });

  it("projects movie release types from TMDB availability: earliest per type, one entry per type", async () => {
    const svc = new CalendarService(dbCtx.handle.db);
    const march = await svc.entries(
      { start: "2026-03-01", end: "2026-03-31", domains: ["movie"] },
      NOW
    );
    expect(march.entries.map((e) => [e.releaseType, e.date, e.status])).toEqual([
      ["cinema", "2026-03-13", "missing"],
    ]);
    expect(march.entries[0]!.route).toBe(`/movie/${movieId}`);
    const april = await svc.entries(
      { start: "2026-04-01", end: "2026-04-30", domains: ["movie"] },
      NOW
    );
    expect(april.entries.map((e) => [e.releaseType, e.date, e.status])).toEqual([
      ["digital", "2026-04-02", "unaired"],
    ]);
  });

  it("keeps the real instant for podcast episodes so the client buckets by local day", async () => {
    const svc = new CalendarService(dbCtx.handle.db);
    const result = await svc.entries(
      { start: "2026-03-14", end: "2026-03-14", domains: ["podcast"] },
      NOW
    );
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      date: "2026-03-14",
      at: "2026-03-14T23:30:00.000Z",
      title: "Night Cast",
      detail: "Late night",
      status: "missing",
    });
  });
  it("does not project a historical comic asset link as downloaded after it is recorded missing", async () => {
    const db = dbCtx.handle.db;
    const repo = new ComicRepository(db);
    const series = await repo.createSeries({ title: "Calendar comic" });
    const issue = await repo.upsertIssue(series, { issueIdentifier: "1", coverDate: "2025-01-10" });
    await seedFileAsset("calendar-comic-asset");
    await repo.linkIssueFile(issue, "calendar-comic-asset");
    const svc = new CalendarService(db);
    const entries = async () => (await svc.entries({ start: "2025-01-01", end: "2025-01-31", domains: ["comic"] }, NOW)).entries;
    expect((await entries())[0]).toMatchObject({ hasFile: true, status: "downloaded", id: issue, parentId: series, route: `/comics/${series}` });
    await db.updateTable("file_assets").set({ missing_since: "2026-01-01T00:00:00.000Z" }).where("id", "=", "calendar-comic-asset").execute();
    expect((await entries())[0]).toMatchObject({ hasFile: false, status: "missing" });
  });

  it("filters by domain, status and monitoring, and rejects unknown filter values and unbounded ranges", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/calendar?start=2026-03-01&end=2026-03-31&domains=episode&status=missing,unaired",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ entries: CalendarEntry[]; counts: { total: number } }>();
    expect(body.entries.map((e) => e.detail)).toEqual(["Aired, missing", "Future"]);
    expect(body.counts.total).toBe(2);

    const unmon = await app.inject({
      method: "GET",
      url: "/api/v1/calendar?start=2026-03-01&end=2026-03-31&monitored=unmonitored",
      headers: { cookie },
    });
    expect(unmon.json<{ entries: CalendarEntry[] }>().entries.map((e) => e.detail)).toEqual([
      "Unmonitored",
    ]);

    const bad = await app.inject({
      method: "GET",
      url: "/api/v1/calendar?start=2026-03-01&end=2026-03-31&domains=books",
      headers: { cookie },
    });
    expect(bad.statusCode).toBe(400);
    const wide = await app.inject({
      method: "GET",
      url: "/api/v1/calendar?start=2024-01-01&end=2026-03-31",
      headers: { cookie },
    });
    expect(wide.statusCode).toBe(400);
    const malformed = await app.inject({
      method: "GET",
      url: "/api/v1/calendar?start=2026-3-1&end=2026-03-31",
      headers: { cookie },
    });
    expect(malformed.statusCode).toBe(400);
    expect(() => validateRange("2026-02-30", "2026-03-01")).toThrow();
  });

  it("renders the same entries as an iCal feed with all-day events and domain/status categories", async () => {
    const userId = (
      await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()
    ).id;
    const { raw } = await issueToken(dbCtx.handle.db, {
      userId,
      name: "calendar-feed",
      scopes: ["calendar-feed"],
    });
    const res = await app.inject({
      method: "GET",
      url: `/feeds/calendar.ics?token=${raw}&domains=episode&past=180&future=180`,
    });
    // the seeded window is fixed while the feed window is relative to "now": prove the contract on
    // the renderer with the service's own entries, and prove the route serves text/calendar
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/calendar");
    expect(res.body).toContain("BEGIN:VCALENDAR");

    const svc = new CalendarService(dbCtx.handle.db);
    const { entries } = await svc.entries({ start: "2026-03-01", end: "2026-03-31" }, NOW);
    const ics = renderIcs(entries, { name: "Mediarr", stamp: NOW });
    expect(ics).toContain("DTSTART;VALUE=DATE:20260310");
    expect(ics).toContain("DTEND;VALUE=DATE:20260311");
    expect(ics).toContain("SUMMARY:The Ledger S01E01 — Aired\\, on disk");
    expect(ics).toContain("CATEGORIES:Episode,downloaded");
    expect(ics).toContain("DTSTART:20260314T233000Z");
    // every line is folded within the RFC 5545 limit
    for (const line of ics.split("\r\n")) expect(line.length).toBeLessThanOrEqual(75);
  });
});

describe("episode summary (FS093)", () => {
  it("serves the stored summary and runtime, null when none, 404 for an unknown episode", async () => {
    const db = dbCtx.handle.db;
    const repo = new SeriesRepository(db);
    const ep = await repo.addEpisode(seriesId, { seasonNumber: 9, episodeNumber: 1, title: "Summary" });
    const get = (id: string) => app.inject({ method: "GET", url: `/api/v1/episodes/${id}/summary`, headers: { cookie } });
    expect((await get(ep)).json()).toEqual({ overview: null, runtimeMinutes: null });
    await repo.refreshEpisodeMetadata(ep, { title: null, airDate: null, runtime: 42, overview: "A ledger opens." }, "1/9:1");
    expect((await get(ep)).json()).toEqual({ overview: "A ledger opens.", runtimeMinutes: 42 });
    expect((await get("no-such-episode")).statusCode).toBe(404);
  });
});

describe("AU-B6 calendar truth and privacy", () => {
  async function availability(identityId: string, date: string): Promise<void> {
    await dbCtx.handle.db
      .insertInto("metadata_fields")
      .values({
        identity_id: identityId,
        field: "availability",
        value: JSON.stringify([{ region: "US", date: `${date}T00:00:00.000Z`, type: 3 }]),
        source_provider: "tmdb",
        source_id: null,
        fetched_at: nowIso(),
        confidence: 1,
        locked: 0,
        locked_at: null,
        stale: 0,
      } as never)
      .execute();
  }

  it("does not call a movie downloaded when its only file is recorded missing", async () => {
    const db = dbCtx.handle.db;
    const movies = new MovieRepository(db);
    const reel = await movies.create({ title: "Reel", year: 2026, monitored: true });
    await availability(reel, "2026-03-11");
    await seedFileAsset("fa-reel");
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", reel)
      .executeTakeFirstOrThrow();
    await movies.attachFile(edition.id, "fa-reel");
    const read = async () =>
      (
        await new CalendarService(db).entries(
          { start: "2026-03-01", end: "2026-03-31", domains: ["movie"] },
          NOW
        )
      ).entries.find((e) => e.parentId === reel);
    expect(await read()).toMatchObject({ status: "downloaded", hasFile: true });
    await db.updateTable("file_assets").set({ missing_since: NOW.toISOString() }).where("id", "=", "fa-reel").execute();
    expect(await read()).toMatchObject({ status: "missing", hasFile: false });
  });

  it("hides a series that owns a present private file from the calendar and its detail route", async () => {
    const db = dbCtx.handle.db;
    const series = new SeriesRepository(db);
    const hidden = await series.create({ title: "Hidden Ledger", year: 2024, monitored: true });
    const episode = await series.addEpisode(hidden, {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Private",
      airDate: "2026-03-11",
    });
    await seedFileAsset("fa-private");
    await series.mapFileToEpisodes("fa-private", [episode]);
    const scene = "scene-private-calendar";
    const now = nowIso();
    await db.insertInto("media_identities").values({ id: scene, kind: "scene", created_at: now, updated_at: now } as never).execute();
    await db
      .insertInto("adult_scenes")
      .values({ identity_id: scene, title: "Private fixture", studio: null, site: null, release_date: null, performers: null, monitored: 1, file_asset_id: "fa-private" } as never)
      .execute();

    const window = { start: "2026-03-01", end: "2026-03-31", domains: ["episode" as const] };
    const outside = await new CalendarService(db).entries(window, NOW);
    expect(outside.entries.some((e) => e.parentId === hidden)).toBe(false);
    const inside = await new CalendarService(db).entries({ ...window, adult: true }, NOW);
    expect(inside.entries.some((e) => e.parentId === hidden)).toBe(true);

    // the adult domain is not enabled, so even the administrator is outside the scope
    const detail = await app.inject({ method: "GET", url: `/api/v1/series/${hidden}`, headers: { cookie } });
    expect(detail.statusCode).toBe(404);
    const visible = await app.inject({ method: "GET", url: `/api/v1/series/${seriesId}`, headers: { cookie } });
    expect(visible.statusCode).toBe(200);
    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/calendar?start=2026-03-01&end=2026-03-31&domains=episode",
      headers: { cookie },
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { entries: CalendarEntry[] }).entries.some((e) => e.parentId === hidden)).toBe(false);
  });
});
