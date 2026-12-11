import { type Kysely } from "kysely";

/** Download client configuration + torrent seed contracts (M05). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("download_clients")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("kind", "text", (c) => c.notNull()) // qbittorrent|sabnzbd|transmission|nzbget|deluge|blackhole|httpdirect
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("priority", "integer", (c) => c.notNull())
    .addColumn("host", "text")
    .addColumn("port", "integer")
    .addColumn("use_ssl", "integer", (c) => c.notNull())
    .addColumn("url_base", "text")
    .addColumn("username", "text")
    .addColumn("password", "text") // encrypted-at-rest is an M15 hardening item; never logged (pino redaction)
    .addColumn("api_key", "text")
    .addColumn("category", "text")
    .addColumn("settings", "text", (c) => c.notNull()) // JSON adapter-specific extras (watch dir, etc.)
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("seed_contracts")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("grab_id", "text", (c) => c.notNull().unique())
    .addColumn("min_ratio", "real")
    .addColumn("min_seed_time_seconds", "integer")
    .addColumn("pack_min_seed_time_seconds", "integer")
    .addColumn("source", "text", (c) => c.notNull()) // "indexer-policy" | "user-policy" | "merged"
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("satisfied_at", "text")
    .execute();

  // stall tracking strikes live on grabs
  await db.schema.alterTable("grabs").addColumn("stall_strikes", "integer").execute();
  await db.schema.alterTable("grabs").addColumn("last_progress", "real").execute();
  await db.schema.alterTable("grabs").addColumn("last_progress_at", "text").execute();
  await db.schema.alterTable("grabs").addColumn("failure_reason", "text").execute();
  await db.schema.alterTable("grabs").addColumn("output_path", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const col of ["stall_strikes", "last_progress", "last_progress_at", "failure_reason", "output_path"]) {
    await db.schema.alterTable("grabs").dropColumn(col).execute();
  }
  await db.schema.dropTable("seed_contracts").execute();
  await db.schema.dropTable("download_clients").execute();
}
