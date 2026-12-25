import type { Kysely } from "kysely";

/**
 * Kept source links (owner decision 2026-12-16): an opted-in donor app (Radarr, Sonarr, Lidarr,
 * Readarr, Prowlarr, Bazarr, Mylar) whose API key Mediarr keeps, sealed, so the scheduled
 * `migration.source-sync` job can repeat the reviewed import until takeover. `api_key` is a sealed
 * envelope (secretBox); `path_mappings` is the donor→Mediarr path list the file reconciliation uses.
 * The link is forgotten (row deleted) after takeover. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("source_links")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("app", "text", (c) => c.notNull())
    .addColumn("location", "text", (c) => c.notNull())
    .addColumn("api_key", "text", (c) => c.notNull())
    .addColumn("path_mappings", "text", (c) => c.notNull().defaultTo("[]"))
    .addColumn("enabled", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("last_run_at", "text")
    .addColumn("last_status", "text")
    .addColumn("last_detail", "text")
    .execute();
  await db.schema
    .createIndex("source_links_app_location")
    .on("source_links")
    .columns(["app", "location"])
    .unique()
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("source_links").execute();
}
