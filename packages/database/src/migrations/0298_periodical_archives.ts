import type { Kysely } from "kysely";

/** OM109: immutable completion evidence, separate from mutable retention policy or file location.
 * IDs deliberately survive deletion of current metadata and operation bookkeeping; loss of the
 * corroborating operation never authorizes a retention recycle. No media files are touched here. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("periodical_archives")
    .addColumn("plan_id", "text", (c) => c.primaryKey())
    .addColumn("issue_identity_id", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text", (c) => c.notNull())
    .addColumn("target_root_folder_id", "text", (c) => c.notNull())
    .addColumn("target_root_path", "text", (c) => c.notNull())
    .addColumn("target_path", "text", (c) => c.notNull())
    .addColumn("device_id", "text", (c) => c.notNull())
    .addColumn("inode", "text", (c) => c.notNull())
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("mtime", "text", (c) => c.notNull())
    .addColumn("sha256", "text", (c) => c.notNull())
    .addColumn("completed_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("periodical_archives_asset_target_idx")
    .on("periodical_archives")
    .columns(["file_asset_id", "target_path"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("periodical_archives").ifExists().execute();
}
