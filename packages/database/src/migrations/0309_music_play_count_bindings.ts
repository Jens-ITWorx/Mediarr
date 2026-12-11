import type { Kysely } from "kysely";

/** Account/config/source-bound read mapping, never media playback or retention authority. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("music_play_count_bindings")
    .addColumn("integration_id", "text", c => c.notNull().references("integrations.id").onDelete("cascade"))
    .addColumn("file_asset_id", "text", c => c.notNull().references("file_assets.id").onDelete("cascade"))
    .addColumn("remote_item_id", "text", c => c.notNull())
    .addColumn("account_id", "text", c => c.notNull())
    .addColumn("config_revision", "text", c => c.notNull())
    .addColumn("source_revision", "text", c => c.notNull())
    .addColumn("created_at", "text", c => c.notNull())
    .addColumn("updated_at", "text", c => c.notNull())
    .addPrimaryKeyConstraint("music_play_count_bindings_pk", ["integration_id", "file_asset_id"])
    .addUniqueConstraint("music_play_count_bindings_remote", ["integration_id", "remote_item_id"])
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("music_play_count_bindings").ifExists().execute();
}
