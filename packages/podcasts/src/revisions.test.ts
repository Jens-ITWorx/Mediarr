import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { PodcastRepository, enclosureRevised } from "./repository.js";
import type { PodcastFeedEpisode } from "./feed.js";

const meta = {
  title: "Revisions",
  author: null,
  description: null,
  imageUrl: null,
  language: null,
  link: null,
  categories: [],
  explicit: null,
  podcastGuid: null,
  extras: { persons: [], funding: [], liveItems: [] },
};
const episode = (url: string, length: number | null): PodcastFeedEpisode => ({
  guid: "rev-1",
  title: "Episode",
  enclosureUrl: url,
  enclosureType: "audio/mpeg",
  publishedAt: "2026-01-01T00:00:00Z",
  durationSeconds: 60,
  season: null,
  episode: null,
  description: null,
  enclosureLength: length,
  episodeType: null,
  imageUrl: null,
  link: null,
  chaptersUrl: null,
  transcriptUrl: null,
  extras: { persons: [], alternateEnclosures: [] },
});

describe("enclosureRevised", () => {
  it("ignores rotating tracking prefixes and query strings, flags a new upload or size", () => {
    const base = {
      url: "https://dts.podtrac.com/redirect.mp3/cdn.example/ep-1.mp3?ts=1",
      length: 1000,
    };
    expect(
      enclosureRevised(base, { url: "https://op3.dev/e/cdn.example/ep-1.mp3?ts=2", length: 1010 })
    ).toBe(false);
    expect(
      enclosureRevised(base, { url: "https://cdn.example/ep-1-fixed.mp3", length: 1000 })
    ).toBe(true);
    expect(enclosureRevised(base, { url: base.url, length: 2000 })).toBe(true);
    expect(enclosureRevised(base, { url: base.url, length: null })).toBe(false);
  });
});

for (const dialect of await testDialects())
  describe(`podcast enclosure revisions [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    afterEach(async () => ctx?.cleanup());

    it("flags a downloaded episode once when the feed replaces its enclosure, never the file", async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      const repo = new PodcastRepository(db);
      const showId = await repo.findOrCreateShow({ feedUrl: "https://feed.example/rev.xml", meta });
      const id = await repo.upsertEpisode(showId, episode("https://cdn.example/ep-1.mp3", 1000));
      // Not downloaded yet: a changed enclosure is simply the one to download.
      await repo.upsertEpisode(showId, episode("https://cdn.example/ep-1-v2.mp3", 1000));
      expect((await repo.getEpisode(id))!.revision).toBeNull();

      const fileId = randomUUID();
      const now = nowIso();
      await db
        .insertInto("file_assets")
        .values({
          id: fileId,
          path: `/podcasts/${fileId}.mp3`,
          size_bytes: 1000,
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
        })
        .execute();
      await db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: fileId })
        .where("identity_id", "=", id)
        .execute();

      await repo.upsertEpisode(showId, episode("https://cdn.example/ep-1-v2.mp3?ts=9", 1000));
      expect((await repo.getEpisode(id))!.revision).toBeNull();
      await repo.upsertEpisode(showId, episode("https://cdn.example/ep-1-v3.mp3", 1400));
      await repo.upsertEpisode(showId, episode("https://cdn.example/ep-1-v4.mp3", 1500));
      const revised = await repo.getEpisode(id);
      // The first replaced enclosure is kept; the downloaded file is untouched.
      expect(revised!.revision).toMatchObject({
        previousUrl: "https://cdn.example/ep-1-v2.mp3?ts=9",
        previousLength: 1000,
      });
      expect(revised!.fileAssetId).toBe(fileId);

      await repo.dismissEpisodeRevision(id);
      expect((await repo.getEpisode(id))!.revision).toBeNull();
    });
  });
