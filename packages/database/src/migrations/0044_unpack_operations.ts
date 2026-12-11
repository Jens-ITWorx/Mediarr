import type { Kysely } from "kysely";

/**
 * Durable general-unpack state and staging-space reservations. Extraction output is temporary, but
 * its ownership and capacity claim must survive worker crashes so a retry can reconcile instead of
 * silently leaking or overcommitting staging storage.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("unpack_operations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("grab_id", "text", (c) =>
      c.notNull().unique().references("grabs.id").onDelete("cascade")
    )
    .addColumn("source_path", "text", (c) => c.notNull())
    .addColumn("source_identity", "text", (c) => c.notNull())
    .addColumn("staging_path", "text")
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("device_id", "text")
    .addColumn("volume_root", "text")
    .addColumn("reserved_bytes", "bigint", (c) => c.notNull().defaultTo(0))
    .addColumn("archive_count", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("entry_count", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("extracted_bytes", "bigint", (c) => c.notNull().defaultTo(0))
    .addColumn("manifest", "text")
    .addColumn("error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .addColumn("released_at", "text")
    .execute();
  await db.schema
    .createIndex("unpack_operations_active_reservation")
    .on("unpack_operations")
    .columns(["device_id", "released_at"])
    .execute();
  await db.schema
    .createIndex("unpack_operations_status")
    .on("unpack_operations")
    .columns(["status", "updated_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("unpack_operations").execute();
}
