import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { PodcastRepository } from "./repository.js";
import type { PodcastFeedEpisode } from "./feed.js";

const meta = (title: string) => ({
  title,
  author: null,
  description: null,
  imageUrl: null,
  language: null,
  link: null,
  categories: [],
  explicit: null,
  podcastGuid: null,
  extras: { persons: [], funding: [], liveItems: [] },
});

function episode(guid: string, publishedAt: string | null): PodcastFeedEpisode {
  return {
    guid,
    title: guid,
    enclosureUrl: `https://cdn.invalid/${guid}.mp3`,
    enclosureType: "audio/mpeg",
    publishedAt: publishedAt as string,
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
  };
}

for (const dialect of await testDialects()) {
  describe(`Podcast list counts [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: PodcastRepository;
    let tmp: string;
    beforeEach(async () => {
      ctx = await dialect.create();
      repo = new PodcastRepository(ctx.handle.db);
      tmp = mkdtempSync(path.join(tmpdir(), "mediarr-pod-counts-"));
    });
    afterEach(async () => {
      await ctx.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    });

    it("counts in the database exactly as the per-episode rules say", async () => {
      const db = ctx.handle.db;
      const assets = new FileAssetRepository(db);
      const busy = await repo.findOrCreateShow({
        feedUrl: "https://busy.invalid/feed",
        meta: meta("Busy"),
      });
      const empty = await repo.findOrCreateShow({
        feedUrl: "https://empty.invalid/feed",
        meta: meta("Empty"),
      });
      // [guid, published, has file, wanted, monitored, last error]
      const cases: [string, string | null, boolean, number, number, string | null][] = [
        ["a", "2024-03-01T00:00:00.000Z", true, 0, 1, null],
        ["b", "2024-05-01T00:00:00.000Z", false, 1, 1, "timeout"],
        ["c", "", false, 1, 0, ""],
        ["d", null, true, 0, 0, "old error, file present"],
        ["e", "2024-04-01T00:00:00.000Z", false, 0, 1, "404"],
      ];
      for (const [guid, published, hasFile, wanted, monitored, error] of cases) {
        const id = await repo.upsertEpisode(busy, episode(guid, published));
        const file = hasFile
          ? await assets.upsertByPath({ path: path.join(tmp, `${guid}.mp3`), sizeBytes: 1 })
          : null;
        await db
          .updateTable("podcast_episodes")
          .set({
            file_asset_id: file?.id ?? null,
            wanted,
            monitored,
            last_error: error,
            published_at: published,
          })
          .where("identity_id", "=", id)
          .execute();
      }

      const shows = await repo.listShowsWithCounts();
      const byId = new Map(shows.map((show) => [show.identityId, show]));
      expect(byId.get(busy)).toMatchObject({
        counts: { all: 5, downloaded: 2, wanted: 2, skipped: 2, failed: 2 },
        latestPublishedAt: "2024-05-01T00:00:00.000Z",
      });
      expect(byId.get(empty)).toMatchObject({
        counts: { all: 0, downloaded: 0, wanted: 0, skipped: 0, failed: 0 },
        latestPublishedAt: null,
      });
      await db.updateTable("podcast_episodes").set({ episode_type: "bonus" }).where("show_identity_id", "=", busy).where("guid", "=", "b").execute();
      const returnedRows: number[] = [];
      const observed = new PodcastRepository(db.withPlugin({
        transformQuery: (args) => args.node,
        async transformResult(args) {
          returnedRows.push(args.result.rows.length);
          return args.result;
        },
      }));
      const page = await observed.listEpisodesPage(busy, { limit: 1 });
      expect(page.episodes).toHaveLength(1);
      expect(page.total).toBe(5);
      expect(page.counts).toEqual({ all: 5, downloaded: 2, wanted: 2, skipped: 2, failed: 2, extras: 1 });
      expect(returnedRows.every((count) => count <= 1)).toBe(true);
      expect((await repo.listEpisodesPage(empty)).counts).toEqual({ all: 0, downloaded: 0, wanted: 0, skipped: 0, failed: 0, extras: 0 });
    });
  });
}
