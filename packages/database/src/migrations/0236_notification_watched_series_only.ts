import type { Kysely } from "kysely";

/**
 * FE067: a notification rule can limit new-episode news to series somebody watched in the last
 * three months (play states an enabled media server reported). Off (0) for every existing rule.
 * Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("notification_rules")
    .addColumn("watched_series_only", "integer", (column) => column.notNull().defaultTo(0))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("notification_rules").dropColumn("watched_series_only").execute();
}
