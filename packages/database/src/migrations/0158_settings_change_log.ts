import type { Kysely } from "kysely";

/**
 * ST003: one row per successful settings mutation, written centrally after the response. Only the
 * route, its parameters and the NAMES of the submitted fields are kept, never their values, so no
 * secret or credential can land in the history.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("settings_change_log")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("actor_id", "text")
    .addColumn("area", "text", (column) => column.notNull())
    .addColumn("action", "text", (column) => column.notNull())
    .addColumn("method", "text", (column) => column.notNull())
    .addColumn("route", "text", (column) => column.notNull())
    .addColumn("params", "text", (column) => column.notNull())
    .addColumn("fields", "text", (column) => column.notNull())
    .addColumn("status_code", "integer", (column) => column.notNull())
    .addColumn("created_at", "text", (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex("settings_change_log_created_idx")
    .on("settings_change_log")
    .columns(["created_at", "id"])
    .execute();
  await db.schema
    .createIndex("settings_change_log_area_idx")
    .on("settings_change_log")
    .columns(["area", "created_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("settings_change_log").execute();
}
