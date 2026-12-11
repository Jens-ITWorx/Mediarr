import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import type { PodcastFeedStore } from "@mediarr/podcasts";

type Update = Parameters<PodcastFeedStore["record"]>[1];

/** A feed move changes the subscription and its existing monitor together; never merges identities.
 * Credentials belong to an origin, so an origin change atomically forgets the old credentials.
 */
export async function recordPodcastFeedState(db: Db, locator: string, update: Update) {
  return db.transaction().execute(async (trx) => {
    let source = trx.selectFrom("podcast_shows").select(["identity_id", "feed_auth"])
      .where("feed_url", "=", locator);
    if (isPostgresDb(trx)) source = source.forUpdate();
    const show = await source.executeTakeFirst();
    if (!show) return null;
    const next = update.finalUrl && update.finalUrl !== locator ? update.finalUrl : null;
    if (next) {
      const taken = await trx.selectFrom("podcast_shows").select("identity_id")
        .where("feed_url", "=", next).where("identity_id", "<>", show.identity_id).executeTakeFirst();
      if (taken) return { identityId: show.identity_id, moved: false, conflict: true, clearedAuth: false };
    }
    const crossOrigin = next !== null && new URL(locator).origin !== new URL(next).origin;
    const at = nowIso();
    await trx.updateTable("podcast_shows").set({ feed_etag: update.etag,
      feed_last_modified: update.lastModified, updated_at: at,
      ...(next ? { feed_url: next } : {}), ...(crossOrigin ? { feed_auth: null } : {}),
    }).where("identity_id", "=", show.identity_id).execute();
    if (next) await trx.updateTable("monitorable_sources").set({ locator: next, updated_at: at })
      .where("kind", "=", "podcast").where("locator", "=", locator).execute();
    return { identityId: show.identity_id, moved: next !== null, conflict: false,
      clearedAuth: crossOrigin && show.feed_auth !== null };
  });
}
