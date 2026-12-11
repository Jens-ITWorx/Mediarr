import type { Kysely } from "kysely";

/**
 * FE091 (owner decision 2026-11-11): a per-show rule "remove an episode N days after it was
 * listened to". Off (null) by default; removal stays the existing reversible recycle path.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("podcast_shows").addColumn("retention_listened_days", "integer").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("podcast_shows").dropColumn("retention_listened_days").execute();
}
