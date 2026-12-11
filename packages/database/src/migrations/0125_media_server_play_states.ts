import type { Kysely } from "kysely";

/**
 * Watched state as one media server reports it for a library file (TODO 334). Evidence only: a
 * retention policy may require it, but nothing here ever authorizes a deletion by itself.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("media_server_play_states")
    .addColumn("integration_id", "text", (c) =>
      c.notNull().references("integrations.id").onDelete("cascade")
    )
    .addColumn("file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("played", "integer", (c) => c.notNull())
    .addColumn("last_played_at", "text")
    .addColumn("observed_at", "text", (c) => c.notNull())
    // the file as it was when the state was read: new bytes at the same record void the evidence
    .addColumn("file_size_bytes", "bigint")
    .addColumn("file_mtime", "text")
    .addPrimaryKeyConstraint("media_server_play_states_pk", ["integration_id", "file_asset_id"])
    .execute();
  await db.schema
    .createIndex("media_server_play_states_file_idx")
    .on("media_server_play_states")
    .column("file_asset_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("media_server_play_states").ifExists().execute();
}
