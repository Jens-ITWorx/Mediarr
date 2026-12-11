import { type Kysely } from "kysely";

/**
 * Podcasts (M38). A podcast SHOW is a recurring RSS feed; EPISODES are its feed items with audio
 * enclosures. Podcasts COMPOSE the existing MonitorableSource machinery (one monitor.tick loop —
 * NO PodcastScheduler): a monitorable_source of kind "podcast" drives discovery; episodes land on
 * the identity graph. Downloads (enclosure HTTP) → Media Truth → journaled import reuse the shared
 * pipeline. Retention keeps a bounded window of recent episodes.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("podcast_shows")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("feed_url", "text", (c) => c.notNull().unique())
    .addColumn("author", "text")
    .addColumn("description", "text")
    .addColumn("image_url", "text")
    .addColumn("language", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("root_folder", "text")
    // retention: keep the newest N episodes (null = keep all); older imported episodes are pruned
    .addColumn("retention_keep_recent", "integer")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("podcast_episodes")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("show_identity_id", "text", (c) => c.notNull().references("podcast_shows.identity_id").onDelete("cascade"))
    .addColumn("guid", "text", (c) => c.notNull()) // durable feed item id (dedupe)
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("enclosure_url", "text")
    .addColumn("enclosure_type", "text") // audio/mpeg, audio/x-m4a, ...
    .addColumn("published_at", "text")
    .addColumn("duration_seconds", "integer")
    .addColumn("season", "integer")
    .addColumn("episode", "integer")
    .addColumn("description", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("wanted", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("file_asset_id", "text", (c) => c.references("file_assets.id").onDelete("set null"))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("podcast_episodes_show_idx")
    .on("podcast_episodes")
    .columns(["show_identity_id", "published_at"])
    .execute();
  await db.schema
    .createIndex("podcast_episodes_guid_idx")
    .on("podcast_episodes")
    .columns(["show_identity_id", "guid"])
    .unique()
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("podcast_episodes").execute();
  await db.schema.dropTable("podcast_shows").execute();
}
