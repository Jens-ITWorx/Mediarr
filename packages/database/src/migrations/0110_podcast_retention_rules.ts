import type { Kysely } from "kysely";

/**
 * Podcast retention beyond "keep newest N": per-show maximum age and listened-only removal, and
 * per-episode favorite (never removed by retention) and listened state.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("podcast_episodes")
    .addColumn("favorite", "integer", (c) => c.notNull().defaultTo(0))
    .execute();
  await db.schema.alterTable("podcast_episodes").addColumn("listened_at", "text").execute();
  await db.schema
    .alterTable("podcast_shows")
    .addColumn("retention_max_age_days", "integer")
    .execute();
  await db.schema
    .alterTable("podcast_shows")
    .addColumn("retention_listened_only", "integer", (c) => c.notNull().defaultTo(0))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("podcast_shows").dropColumn("retention_listened_only").execute();
  await db.schema.alterTable("podcast_shows").dropColumn("retention_max_age_days").execute();
  await db.schema.alterTable("podcast_episodes").dropColumn("listened_at").execute();
  await db.schema.alterTable("podcast_episodes").dropColumn("favorite").execute();
}
