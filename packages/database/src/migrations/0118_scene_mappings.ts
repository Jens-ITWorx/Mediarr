import type { Kysely } from "kysely";

/**
 * Scene numbering per episode (master TODO 272): releases of anime (and some shows) are numbered
 * by the scene, which can differ from TVDB's seasons and absolute numbers. Mappings come from
 * TheXEM and let release decisions accept a release numbered either way.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("scene_mappings")
    .addColumn("episode_identity_id", "text", (c) => c.primaryKey().notNull())
    .addColumn("series_identity_id", "text", (c) => c.notNull())
    .addColumn("scene_season", "integer")
    .addColumn("scene_episode", "integer")
    .addColumn("scene_absolute", "integer")
    .addColumn("source", "text", (c) => c.notNull())
    .addColumn("fetched_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("scene_mappings_series_idx")
    .on("scene_mappings")
    .column("series_identity_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("scene_mappings").ifExists().execute();
}
