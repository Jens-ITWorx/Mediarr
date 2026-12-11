import type { Kysely } from "kysely";

/**
 * Operator release-group corrections for imported Movie/Series files (master TODO 142). Bound to
 * the file identity at correction time (device, inode, size): new bytes at the same path never
 * inherit a correction made for the old ones.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("file_release_group_overrides")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().notNull().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("release_group", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("device_id", "text")
    .addColumn("inode", "text")
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("quick_hash", "text")
    // A cleared correction stays as inactive evidence, so rename history it produced is not
    // mistaken for import provenance afterwards.
    .addColumn("active", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("set_by", "text")
    .addColumn("set_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("file_release_group_overrides").ifExists().execute();
}
