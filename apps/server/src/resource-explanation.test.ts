import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  AcquisitionExclusionRepository,
  BookRepository,
  IdentityRepository,
  MovieRepository,
  MusicRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { TombstoneService } from "@mediarr/metadata";
import { BookMonitoringService } from "@mediarr/books";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { ComicRepository } from "@mediarr/comics";
import { PodcastRepository } from "@mediarr/podcasts";
import { CreatorRepository } from "@mediarr/creator";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

const explain = async (resourceRef: string) => {
  const response = await app.inject({
    url: `/api/v1/explain?resourceRef=${encodeURIComponent(resourceRef)}`,
    headers: { cookie },
  });
  return response;
};
const codes = (body: { search: { blockers: { code: string }[] } }) =>
  body.search.blockers.map((blocker) => blocker.code).sort();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-explain-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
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
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("unified why-explanation", () => {
  it("explains a monitored, released, missing movie as eligible with no blockers", async () => {
    const movieId = await new MovieRepository(dbCtx.handle.db).create({
      title: "Explained Movie",
      year: 2001,
      monitored: true,
    });
    const response = await explain(`movie:${movieId}`);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      version: 1,
      title: "Explained Movie",
      monitored: { value: true },
      files: { present: 0 },
      search: { eligible: true, blockers: [] },
      lastDecision: null,
    });
  });

  it("names every reason a movie is not searched", async () => {
    const db = dbCtx.handle.db;
    const movieId = await new MovieRepository(db).create({
      title: "Blocked Movie",
      year: 2001,
      monitored: false,
    });
    const ref = `movie:${movieId}`;
    await new AcquisitionExclusionRepository(db).record({
      scopeType: "item",
      domain: "movie",
      resourceRef: ref,
      title: "Blocked Movie",
      reason: "Operator does not want this title",
    });
    await new TombstoneService(db).record({
      title: "Blocked Movie",
      reason: "operator_deleted",
      resourceRef: ref,
      identityId: movieId,
    });
    const body = (await explain(ref)).json();
    expect(codes(body)).toEqual(["deleted", "excluded", "not_monitored"]);
    expect(body.search.eligible).toBe(false);
    expect(JSON.stringify(body)).toContain("Operator does not want this title");
  });

  it("reports runtime and Observe blockers and the last decision summary", async () => {
    const db = dbCtx.handle.db;
    const movieId = await new MovieRepository(db).create({
      title: "Mode Movie",
      year: 2001,
      monitored: true,
    });
    const ref = `movie:${movieId}`;
    await db
      .insertInto("decision_snapshots")
      .values({
        id: randomUUID(),
        resource_ref: ref,
        search_attempt_id: null,
        profile_id: null,
        config_fingerprint: "f".repeat(16),
        candidates: JSON.stringify([
          { title: "A", rejections: ["quality not allowed"] },
          { title: "B", rejections: ["quality not allowed", "below minimum seeders"] },
          { title: "C", rejections: [] },
        ]),
        winner_title: "C",
        decided_at: nowIso(),
        correlation_id: randomUUID(),
      })
      .execute();
    await runtime.mode.set("paused");
    await runtime.mode.setObserve(true);
    try {
      const body = (await explain(ref)).json();
      expect(codes(body)).toEqual(["observe", "runtime_mode"]);
      expect(body.lastDecision).toMatchObject({
        winnerTitle: "C",
        candidates: 3,
        rejected: 2,
        topRejections: [
          { reason: "quality not allowed", count: 2 },
          { reason: "below minimum seeders", count: 1 },
        ],
      });
    } finally {
      await runtime.mode.set("normal");
      await runtime.mode.setObserve(false);
    }
  });

  it("explains series and rejects unsupported or unknown references", async () => {
    const seriesId = await new SeriesRepository(dbCtx.handle.db).create({
      title: "Explained Show",
    });
    expect((await explain(`series:${seriesId}`)).json()).toMatchObject({
      title: "Explained Show",
      monitored: { value: true },
    });
    expect((await explain("book:anything")).statusCode).toBe(400);
    expect((await explain(`movie:${randomUUID()}`)).statusCode).toBe(404);
  });
  it("explains music albums with effective artist monitoring and the Soulseek source", async () => {
    const music = new MusicRepository(dbCtx.handle.db);
    const artist = await music.createArtist({ name: "Paused Artist", monitored: false });
    const { albumId } = await music.addAlbum(artist, {
      title: "Explained Album",
      tracks: [
        { disc: 1, track: 1, title: "One" },
        { disc: 1, track: 2, title: "Two" },
      ],
    });
    const response = await explain(`album:${albumId}`);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({
      title: "Explained Album",
      monitored: { value: false },
      files: { present: 0 },
      search: { eligible: false },
      lastDecision: null,
    });
    expect(codes(body)).toEqual(["artist_not_monitored", "source_unconfigured"]);
    expect(body.files).toEqual({ present: 0, expected: 2 });
    expect((await explain(`album:${randomUUID()}`)).statusCode).toBe(404);
  });
  it("explains books per monitored format target, including formats that cannot be searched", async () => {
    const db = dbCtx.handle.db;
    const books = new BookRepository(db);
    const author = await books.createAuthor({ name: "Explained Author" });
    const workId = await books.addWork(author, { title: "Explained Book" });
    await new BookMonitoringService(db).setTargets(workId, [
      { format: "epub" },
      { format: "pdf", monitored: false },
    ]);
    const response = await explain(`book-work:${workId}`);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({
      title: "Explained Book",
      monitored: { value: true },
      files: { present: 0 },
      search: { eligible: true, blockers: [] },
    });
    expect(body.representations).toEqual([
      { slot: "epub", monitored: true, status: "wanted", presentFiles: 0 },
      { slot: "pdf", monitored: false, status: "unmonitored", presentFiles: 0 },
    ]);
    await new BookMonitoringService(db).setTargets(workId, [{ format: "pdf", monitored: false }]);
    expect(codes((await explain(`book-work:${workId}`)).json())).toEqual(["no_formats"]);
  });
  it("explains audiobook editions with the Audio Hunt admission rules", async () => {
    const audiobooks = new AudiobookRepository(dbCtx.handle.db);
    const author = await audiobooks.findOrCreateAuthor({ name: "Explained Narrated Author" });
    const work = await audiobooks.findOrCreateWork(author, { title: "Explained Audiobook" });
    const edition = await audiobooks.createEdition({ workIdentityId: work });
    const wanted = (await explain(`audiobook-edition:${edition}`)).json();
    expect(wanted).toMatchObject({
      title: "Explained Audiobook",
      search: { eligible: true, blockers: [] },
      representations: [],
    });
    await audiobooks.createRepresentation({
      editionIdentityId: edition,
      kind: "single-file",
      source: "acquired",
      isDefault: true,
    });
    const filled = (await explain(`audiobook-edition:${edition}`)).json();
    expect(codes(filled)).toEqual(["has_files"]);
    expect(filled.representations).toHaveLength(1);
  });
  it("explains comic issues with the Missing campaign admission", async () => {
    const comics = new ComicRepository(dbCtx.handle.db);
    const series = await comics.createSeries({ title: "Explained Comic", monitored: false });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const body = (await explain(`comic-issue:${issue}`)).json();
    expect(body.title).toBe("Explained Comic #1");
    expect(codes(body)).toEqual(["series_not_monitored"]);
    await comics.setSeriesMonitored(series, true);
    expect((await explain(`comic-issue:${issue}`)).json().search).toEqual({
      eligible: true,
      blockers: [],
    });
  });
  it("explains podcast episodes from the feed enclosure, never leaking feed secrets", async () => {
    const podcasts = new PodcastRepository(dbCtx.handle.db);
    const show = await podcasts.findOrCreateShow({
      feedUrl: "https://feed.example/why.xml",
      meta: {
        title: "Why Show",
        author: null,
        description: null,
        imageUrl: null,
        language: null,
        link: null,
        categories: [],
        explicit: null,
        podcastGuid: null,
        extras: { persons: [], funding: [], liveItems: [] },
      },
    });
    const episode = await podcasts.upsertEpisode(show, {
      guid: "why-1",
      title: "Episode One",
      enclosureUrl: "https://cdn.example/1.mp3",
      enclosureType: "audio/mpeg",
      publishedAt: "2026-01-01T00:00:00Z",
      durationSeconds: 60,
      season: null,
      episode: null,
      description: null,
      enclosureLength: null,
      episodeType: null,
      imageUrl: null,
      link: null,
      chaptersUrl: null,
      transcriptUrl: null,
      extras: { persons: [], alternateEnclosures: [] },
    });
    await podcasts.recordAttempt(episode, "fetch https://u:WHY_SECRET@cdn.example/1.mp3 failed");
    const body = (await explain(`podcast-episode:${episode}`)).json();
    expect(body).toMatchObject({ title: "Why Show: Episode One", search: { eligible: true } });
    expect(body.lastDecision.rejected).toBe(1);
    expect(JSON.stringify(body)).not.toContain("WHY_SECRET");
  });
  it("explains creator media with the Wanted admission, including scheduled premieres", async () => {
    const creators = new CreatorRepository(dbCtx.handle.db);
    const creator = await creators.findOrCreateCreator({
      providerChannelId: "UC-why",
      name: "Why Channel",
    });
    const { id } = await creators.upsertMedia({
      providerMediaId: "why-video",
      creatorIdentityId: creator,
      title: "Premiere",
      url: "https://www.youtube.com/watch?v=why-video",
      contentKind: "video",
      liveStatus: "is_upcoming",
      publishedAt: "2099-01-01T00:00:00Z",
      durationSeconds: null,
    });
    const body = (await explain(`creator-media:${id}`)).json();
    expect(body.title).toBe("Why Channel: Premiere");
    expect(codes(body)).toEqual(["discovery_only", "not_published"]);
    expect(body.search.eligible).toBe(false);
  });
  it("explains that games are never searched automatically", async () => {
    const db = dbCtx.handle.db;
    const platform = randomUUID();
    await db
      .insertInto("game_platforms")
      .values({ id: platform, name: "Why Console", maker: null })
      .execute();
    const game = await new IdentityRepository(db).create("game");
    await db
      .insertInto("games")
      .values({ identity_id: game, platform_id: platform, title: "Why Game", monitored: 1 })
      .execute();
    const body = (await explain(`game:${game}`)).json();
    expect(body).toMatchObject({
      title: "Why Game",
      monitored: { value: true },
      search: { eligible: false },
    });
    expect(codes(body)).toEqual(["manual_acquisition"]);
  });
});
