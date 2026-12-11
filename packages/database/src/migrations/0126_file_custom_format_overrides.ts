import type { Kysely } from "kysely";

/**
 * Operator custom-format corrections for imported Movie/Series files (master TODO 142). The
 * operator states which custom formats the file on disk matches; upgrade decisions then know the
 * current file's format score. Bound to the file identity at correction time (device, inode, size,
 * quick hash): new bytes at the same path never inherit a correction made for the old ones.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("file_custom_format_overrides")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().notNull().references("file_assets.id").onDelete("cascade")
    )
    // JSON array of custom_formats.id; an empty array means "matches no custom format"
    .addColumn("format_ids", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("device_id", "text")
    .addColumn("inode", "text")
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("quick_hash", "text")
    .addColumn("active", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("set_by", "text")
    .addColumn("set_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("file_custom_format_overrides").ifExists().execute();
}
