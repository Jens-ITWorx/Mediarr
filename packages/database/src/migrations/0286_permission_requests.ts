import type { Kysely } from "kysely";

/**
 * SN099: a household member asks the administrator for one action their role does not allow. One
 * row per request; the administrator allows or refuses it. A decision is a record only: nothing is
 * executed or granted automatically, and the requester's role never changes. Portable SQLite /
 * PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("permission_requests")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("requester_user_id", "text", (column) => column.notNull())
    .addColumn("action", "text", (column) => column.notNull())
    .addColumn("resource_ref", "text")
    .addColumn("label", "text", (column) => column.notNull())
    .addColumn("status", "text", (column) => column.notNull())
    .addColumn("decided_by", "text")
    .addColumn("decided_at", "text")
    .addColumn("created_at", "text", (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex("permission_requests_status_idx")
    .on("permission_requests")
    .columns(["status", "created_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("permission_requests").execute();
}
