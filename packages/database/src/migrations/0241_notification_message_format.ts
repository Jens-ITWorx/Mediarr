import type { Kysely } from "kysely";

/**
 * ST089: per notification target, how much each message says. "compact" sends the title and one
 * short line; NULL or "extended" keeps the full message (the previous behaviour). Portable SQLite /
 * PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("notification_targets").addColumn("message_format", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("notification_targets").dropColumn("message_format").execute();
}
