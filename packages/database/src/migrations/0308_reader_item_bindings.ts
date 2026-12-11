import type { Kysely } from "kysely";

/** Explicit exact remote reader identity mapping. Never playback/retention authority. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("reader_item_bindings")
    .addColumn("integration_id", "text", c => c.notNull().references("integrations.id").onDelete("cascade"))
    .addColumn("file_asset_id", "text", c => c.notNull().references("file_assets.id").onDelete("cascade"))
    .addColumn("remote_item_id", "text", c => c.notNull())
    .addColumn("account_id", "text", c => c.notNull())
    .addColumn("config_revision", "text", c => c.notNull())
    .addColumn("source_revision", "text", c => c.notNull())
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addPrimaryKeyConstraint("reader_item_bindings_pk", ["integration_id", "file_asset_id"])
    .addUniqueConstraint("reader_item_bindings_remote", ["integration_id", "remote_item_id"])
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("reader_item_bindings").ifExists().execute();
}
