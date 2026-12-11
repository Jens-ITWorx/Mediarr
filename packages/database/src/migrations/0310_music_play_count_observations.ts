import type { Kysely } from "kysely";

/** Dated provider/account observations; never playback history or retention authority. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("music_play_count_observations")
    .addColumn("integration_id", "text", c => c.notNull())
    .addColumn("file_asset_id", "text", c => c.notNull())
    .addColumn("binding_revision", "text", c => c.notNull())
    .addColumn("source_db_revision", "text", c => c.notNull())
    .addColumn("play_count", "bigint")
    .addColumn("count_evidence", "text", c => c.notNull())
    .addColumn("last_played_at", "text")
    .addColumn("observed_at", "text", c => c.notNull())
    .addPrimaryKeyConstraint("music_play_count_observations_pk", ["integration_id", "file_asset_id"])
    .addForeignKeyConstraint("music_play_count_observations_binding_fk", ["integration_id", "file_asset_id"], "music_play_count_bindings", ["integration_id", "file_asset_id"], c => c.onDelete("cascade"))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("music_play_count_observations").ifExists().execute();
}
