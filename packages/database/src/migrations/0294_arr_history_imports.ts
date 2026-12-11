import type { Kysely } from "kysely";

/**
 * ST122 (owner decision 2026-11-11): read-only grab/import history copied from opted-in Radarr and
 * Sonarr instances. It is shown on each title as imported history and never drives a decision.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("arr_history_imports")
    .addColumn("source_id", "text", (c) => c.primaryKey())
    .addColumn("source_app", "text", (c) => c.notNull())
    .addColumn("source_location", "text", (c) => c.notNull())
    .addColumn("event_type", "text", (c) => c.notNull())
    .addColumn("source_title", "text", (c) => c.notNull())
    .addColumn("occurred_at", "text", (c) => c.notNull())
    .addColumn("quality", "text")
    .addColumn("indexer", "text")
    .addColumn("tmdb_id", "integer")
    .addColumn("tvdb_id", "integer")
    .addColumn("season_number", "integer")
    .addColumn("episode_number", "integer")
    .addColumn("imported_at", "text", (c) => c.notNull())
    .execute();
  await db.schema.createIndex("arr_history_imports_tmdb_idx").on("arr_history_imports").columns(["tmdb_id", "occurred_at"]).execute();
  await db.schema.createIndex("arr_history_imports_tvdb_idx").on("arr_history_imports").columns(["tvdb_id", "occurred_at"]).execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("arr_history_imports").ifExists().execute();
}
