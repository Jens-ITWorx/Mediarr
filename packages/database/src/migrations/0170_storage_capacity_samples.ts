import type { Kysely } from "kysely";

/**
 * FE004: free-space samples per registered library root, recorded by the scheduled
 * `storage.sample` job. The "disk full in N days" forecast is fitted on these measurements, so it
 * reflects every writer on the filesystem (downloads, other apps), not only files Mediarr placed.
 * Only sizes are stored. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("storage_capacity_samples")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("root_id", "text", (column) => column.notNull())
    .addColumn("root_path", "text", (column) => column.notNull())
    .addColumn("total_bytes", "bigint", (column) => column.notNull())
    .addColumn("free_bytes", "bigint", (column) => column.notNull())
    .addColumn("sampled_at", "text", (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex("storage_capacity_samples_root_idx")
    .on("storage_capacity_samples")
    .columns(["root_id", "sampled_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("storage_capacity_samples").execute();
}
