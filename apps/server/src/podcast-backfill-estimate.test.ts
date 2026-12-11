import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { PodcastRepository } from "@mediarr/podcasts";
import { podcastBackfillEstimate } from "./services/podcastBackfillEstimate.js";

/** OM080: backfill choices with episode counts and the feed's declared sizes. */
describe("podcast backfill estimate", () => {
  let ctx: TestDbContext;
  let show: string;
  beforeAll(async () => {
    ctx = await createSqliteTestDb();
    const repo = new PodcastRepository(ctx.handle.db);
    show = await repo.createShow({
      feedUrl: "https://fixture.invalid/backfill-feed",
      meta: {
        title: "Backfill Fixture",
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
    for (let index = 0; index < 14; index++) {
      const year = index < 4 ? 2026 : 2024;
      const month = String(12 - (index % 12)).padStart(2, "0");
      await repo.upsertEpisode(show, {
        guid: `ep-${index}`,
        title: `Episode ${index}`,
        enclosureUrl: index === 13 ? null : `https://fixture.invalid/${index}.mp3`,
        enclosureType: "audio/mpeg",
        enclosureLength: index === 2 ? null : 10_000_000,
        publishedAt: `${year}-${month}-01T00:00:00.000Z`,
        durationSeconds: 1800,
        season: null,
        episode: index,
        episodeType: "full",
        description: null,
        imageUrl: null,
        link: null,
        chaptersUrl: null,
        transcriptUrl: null,
        extras: { persons: [], alternateEnclosures: [] },
      } as never);
    }
    // One of this year's episodes is already on disk.
    const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path: "/fixture/podcasts/ep-0.mp3",
      sizeBytes: 10_000_000,
    });
    await ctx.handle.db
      .updateTable("podcast_episodes")
      .set({ file_asset_id: file.id })
      .where("guid", "=", "ep-0")
      .execute();
  });
  afterAll(async () => {
    await ctx?.cleanup();
  });
  it("counts only episodes still to fetch and keeps undeclared sizes apart", async () => {
    const estimate = await podcastBackfillEstimate(ctx.handle.db, show, new Date("2026-11-10T00:00:00Z"));
    expect(estimate.alreadyDownloaded).toBe(1);
    expect(estimate.thisYear).toEqual({ episodes: 3, knownBytes: 20_000_000, unknownSize: 1, since: "2026-01-01" });
    // Newest ten: one on disk, one without audio.
    expect(estimate.latest10.episodes).toBe(8);
    // 14 episodes: one has no audio, one is on disk.
    expect(estimate.all).toEqual({ episodes: 12, knownBytes: 110_000_000, unknownSize: 1 });
  });
});
