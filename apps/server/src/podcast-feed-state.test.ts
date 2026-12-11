import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { PodcastRepository } from "@mediarr/podcasts";
import { MonitorEngine } from "@mediarr/monitoring";
import { recordPodcastFeedState } from "./services/podcastFeedState.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
async function fixture() {
  const database = await createSqliteTestDb(); cleanups.push(database.cleanup);
  const db = database.handle.db, repo = new PodcastRepository(db), locator = "https://original.invalid/feed";
  const meta = { title: "Synthetic feed", author: null, description: null, imageUrl: null, language: null,
    link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } };
  const showId = await repo.createShow({ feedUrl: locator, meta });
  await db.updateTable("podcast_shows").set({ feed_auth: "synthetic-encrypted-value" }).where("identity_id", "=", showId).execute();
  const sourceId = await new MonitorEngine(db).createSource({ kind: "podcast", provider: "podcast-feed", locator,
    label: "Synthetic feed", identityRef: `podcast:${showId}`, mode: "future_only" });
  return { db, repo, locator, showId, sourceId, meta };
}

describe("podcast monitor feed state", () => {
  it("keeps temporary locations and same-origin credentials, then moves both durable locators and clears cross-origin auth", async () => {
    const f = await fixture();
    await recordPodcastFeedState(f.db, f.locator, { etag: "old", lastModified: null, finalUrl: null });
    expect(await f.repo.getShow(f.showId)).toMatchObject({ feed_url: f.locator, feed_auth: "synthetic-encrypted-value" });
    const sameOrigin = "https://original.invalid/new-feed";
    expect(await recordPodcastFeedState(f.db, f.locator, { etag: "same", lastModified: null, finalUrl: sameOrigin }))
      .toMatchObject({ moved: true, clearedAuth: false });
    const target = "https://new-origin.invalid/feed";
    expect(await recordPodcastFeedState(f.db, sameOrigin, { etag: "new", lastModified: null, finalUrl: target, clearAuth: true }))
      .toMatchObject({ moved: true, clearedAuth: true, conflict: false });
    expect(await f.repo.getShow(f.showId)).toMatchObject({ feed_url: target, feed_auth: null, feed_etag: "new" });
    expect(await f.db.selectFrom("monitorable_sources").select("locator").where("id", "=", f.sourceId).executeTakeFirstOrThrow())
      .toEqual({ locator: target });
    expect(await recordPodcastFeedState(f.db, f.locator, { etag: "stale", lastModified: null, finalUrl: null })).toBeNull();
  });

  it("never merges subscriptions or partially updates validators/monitoring on a conflicting move", async () => {
    const f = await fixture(), target = "https://another.invalid/feed";
    await f.repo.createShow({ feedUrl: target, meta: f.meta });
    expect(await recordPodcastFeedState(f.db, f.locator, { etag: "wrong-target", lastModified: null, finalUrl: target, clearAuth: true }))
      .toMatchObject({ moved: false, conflict: true, clearedAuth: false });
    expect(await f.repo.getShow(f.showId)).toMatchObject({ feed_url: f.locator, feed_auth: "synthetic-encrypted-value", feed_etag: null });
    expect(await f.db.selectFrom("monitorable_sources").select("locator").where("id", "=", f.sourceId).executeTakeFirstOrThrow())
      .toEqual({ locator: f.locator });
  });
});
