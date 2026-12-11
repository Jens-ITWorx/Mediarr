import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { PodcastRepository, parsePodcastFeed } from "@mediarr/podcasts";
import { matchingCues, parseCues, searchTranscripts } from "./transcriptSearch.js";

/** FE110 — search stored podcast transcripts; read-only. */
const VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\nWelcome to the show\n\n01:02:03.500 --> 01:02:05.000\nWe talk about <b>Café</b> racers\n";

describe("cue parsing", () => {
  it("reads start times in both VTT forms and strips markup", () => {
    expect(parseCues(VTT)).toEqual([
      { startSeconds: 0, text: "Welcome to the show" },
      { startSeconds: 3723.5, text: "We talk about Café racers" },
    ]);
  });
  it("matches case- and accent-insensitively", () => {
    expect(matchingCues(parseCues(VTT), "cafe")).toHaveLength(1);
    expect(matchingCues(parseCues(VTT), "  ")).toEqual([]);
  });
});

describe("searchTranscripts", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("finds the episode and the moment", async () => {
    const db = ctx.handle.db;
    const repo = new PodcastRepository(db);
    const feed = parsePodcastFeed(`<?xml version="1.0"?><rss version="2.0"><channel><title>Cast</title>
<item><title>Ep one</title><guid>ep-1</guid><pubDate>Mon, 03 Mar 2024 10:00:00 GMT</pubDate><enclosure url="https://cast.example/ep1.mp3" length="10" type="audio/mpeg"/></item>
</channel></rss>`);
    const show = await repo.createShow({ feedUrl: "https://cast.example/feed.xml", meta: feed.show });
    const episodeId = await repo.upsertEpisode(show, feed.episodes[0]!);
    const file = await new FileAssetRepository(db).upsertByPath({ path: "/podcasts/ep1.mp3", sizeBytes: 10 });
    await repo.linkEpisodeFile(episodeId, file.id);
    await db
      .insertInto("media_transcripts")
      .values({ resource_ref: `podcast-episode:${episodeId}`, file_asset_id: file.id, format: "vtt", content: VTT, service: "whisper", model: "m", created_at: "2026-11-01T00:00:00Z" })
      .execute();
    const result = await searchTranscripts(db, "racers");
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ episodeId, showTitle: "Cast", episodeTitle: "Ep one", stale: false });
    expect(result.hits[0]!.matches[0]!.startSeconds).toBe(3723.5);
    expect((await searchTranscripts(db, "100%_")).hits).toEqual([]);
    expect((await searchTranscripts(db, "x")).searched).toBe(0);
  });
});
