import type { Kysely } from "kysely";

/**
 * Revised podcast episodes: a feed that replaces a downloaded episode's enclosure (re-upload,
 * corrected audio) is recorded as a revision for review. The downloaded file is never replaced
 * automatically.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("podcast_episodes")
    .addColumn("revision_detected_at", "text")
    .execute();
  await db.schema
    .alterTable("podcast_episodes")
    .addColumn("revision_previous_url", "text")
    .execute();
  await db.schema
    .alterTable("podcast_episodes")
    .addColumn("revision_previous_length", "bigint")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("podcast_episodes").dropColumn("revision_previous_length").execute();
  await db.schema.alterTable("podcast_episodes").dropColumn("revision_previous_url").execute();
  await db.schema.alterTable("podcast_episodes").dropColumn("revision_detected_at").execute();
}
