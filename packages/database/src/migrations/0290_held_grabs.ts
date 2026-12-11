import type { Kysely } from "kysely";

/**
 * FE082: grabs held back because the routed download client did not answer a connection test
 * right before dispatch (only when the operator switched "hold grabs while a client is down" on).
 * No download was started for a held row. When the client answers again the scheduled
 * `acquisition.held-grabs` job queues a fresh search for the item through the normal guarded path
 * (current decision, blocklist and Observe apply) and marks the row released. Portable
 * SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("held_grabs")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("resource_ref", "text", (column) => column.notNull())
    .addColumn("representation_slot", "text")
    .addColumn("release_title", "text", (column) => column.notNull())
    .addColumn("download_client_id", "text", (column) => column.notNull())
    .addColumn("correlation_id", "text", (column) => column.notNull())
    .addColumn("status", "text", (column) => column.notNull())
    .addColumn("held_at", "text", (column) => column.notNull())
    .addColumn("released_at", "text")
    .addColumn("search_job_id", "text")
    .execute();
  await db.schema.createIndex("held_grabs_status_idx").on("held_grabs").columns(["status", "held_at"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("held_grabs").execute();
}
