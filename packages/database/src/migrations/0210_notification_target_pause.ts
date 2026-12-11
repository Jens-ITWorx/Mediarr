import type { Kysely } from "kysely";

/**
 * ST087: after five consecutive delivery failures a notification target pauses itself instead of
 * retrying forever. `paused_at` records when; the operator resumes it explicitly (or a successful
 * test proves the channel works again). Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("notification_targets").addColumn("paused_at", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("notification_targets").dropColumn("paused_at").execute();
}
