import { type Kysely } from "kysely";

/**
 * Podcasts (master TODO 117): credentials for private feeds live in their own SEALED column,
 * never inside the stored feed URL (which is shown, logged redacted, and used as the monitoring
 * locator). JSON `{ "username": "...", "password": "..." }`, encrypted at rest with the SecretBox.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("podcast_shows").addColumn("feed_auth", "text").execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("podcast_shows").dropColumn("feed_auth").execute();
}
