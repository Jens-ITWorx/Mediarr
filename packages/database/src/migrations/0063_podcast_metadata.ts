import { type Kysely } from "kysely";

/**
 * Podcasts (master TODO 106–123): the show and episode rows carry what a podcast app needs to
 * show and manage a subscription — categories, explicit flag, site link, per-episode artwork,
 * episode type (full/trailer/bonus), enclosure size, Podcasting 2.0 chapters/transcript locators,
 * and the durable outcome of the last download attempt so a failed episode can be explained and
 * retried instead of silently re-queued.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("podcast_shows").addColumn("link", "text").execute();
  await db.schema.alterTable("podcast_shows").addColumn("categories", "text").execute(); // JSON string[]
  await db.schema.alterTable("podcast_shows").addColumn("explicit", "integer").execute(); // null=unknown
  await db.schema.alterTable("podcast_shows").addColumn("feed_etag", "text").execute();
  await db.schema.alterTable("podcast_shows").addColumn("feed_last_modified", "text").execute();

  await db.schema.alterTable("podcast_episodes").addColumn("image_url", "text").execute();
  await db.schema.alterTable("podcast_episodes").addColumn("episode_type", "text").execute(); // full|trailer|bonus
  await db.schema.alterTable("podcast_episodes").addColumn("link", "text").execute();
  await db.schema.alterTable("podcast_episodes").addColumn("enclosure_length", "bigint").execute();
  await db.schema.alterTable("podcast_episodes").addColumn("chapters_url", "text").execute();
  await db.schema.alterTable("podcast_episodes").addColumn("transcript_url", "text").execute();
  await db.schema.alterTable("podcast_episodes").addColumn("last_attempt_at", "text").execute();
  await db.schema.alterTable("podcast_episodes").addColumn("last_error", "text").execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  for (const col of ["link", "categories", "explicit", "feed_etag", "feed_last_modified"]) {
    await db.schema.alterTable("podcast_shows").dropColumn(col).execute();
  }
  for (const col of ["image_url", "episode_type", "link", "enclosure_length", "chapters_url", "transcript_url", "last_attempt_at", "last_error"]) {
    await db.schema.alterTable("podcast_episodes").dropColumn(col).execute();
  }
}
