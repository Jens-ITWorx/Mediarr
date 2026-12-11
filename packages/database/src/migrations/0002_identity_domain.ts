import { type Kysely } from "kysely";

/**
 * Identity graph, field provenance, Movie/Series aggregates, file inventory.
 * Portable schema-builder DDL — contract-tested on SQLite and PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // -- identity core ---------------------------------------------------------
  await db.schema
    .createTable("media_identities")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("kind", "text", (c) => c.notNull()) // movie|series|season|episode|... (entity kind)
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("external_aliases")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("identity_id", "text", (c) =>
      c.notNull().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("provider", "text", (c) => c.notNull())
    .addColumn("namespace", "text", (c) => c.notNull())
    .addColumn("value", "text", (c) => c.notNull())
    .addColumn("confidence", "real", (c) => c.notNull())
    .addColumn("verified_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addUniqueConstraint("external_aliases_identity_key", ["identity_id", "provider", "namespace"])
    .execute();
  await db.schema
    .createIndex("external_aliases_lookup_idx")
    .on("external_aliases")
    .columns(["provider", "namespace", "value"])
    .execute();

  await db.schema
    .createTable("title_aliases")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("identity_id", "text", (c) =>
      c.notNull().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("language", "text")
    .addColumn("region", "text")
    .addColumn("type", "text", (c) => c.notNull()) // primary|aka|scene|romanized|translated
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("title_aliases_identity_idx")
    .on("title_aliases")
    .column("identity_id")
    .execute();

  await db.schema
    .createTable("identity_conflicts")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("provider", "text", (c) => c.notNull())
    .addColumn("namespace", "text", (c) => c.notNull())
    .addColumn("value", "text", (c) => c.notNull())
    .addColumn("identity_a", "text", (c) => c.notNull())
    .addColumn("identity_b", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull()) // open|resolved
    .addColumn("resolution", "text")
    .addColumn("detected_at", "text", (c) => c.notNull())
    .addColumn("resolved_at", "text")
    .execute();

  // -- field-level provenance ------------------------------------------------
  await db.schema
    .createTable("metadata_fields")
    .addColumn("identity_id", "text", (c) =>
      c.notNull().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("field", "text", (c) => c.notNull())
    .addColumn("value", "text", (c) => c.notNull()) // JSON-encoded
    .addColumn("source_provider", "text", (c) => c.notNull()) // provider key or "manual"
    .addColumn("source_id", "text")
    .addColumn("fetched_at", "text", (c) => c.notNull())
    .addColumn("confidence", "real", (c) => c.notNull())
    .addColumn("locked", "integer", (c) => c.notNull()) // 0|1 manual lock
    .addColumn("locked_at", "text")
    .addColumn("stale", "integer", (c) => c.notNull())
    .addPrimaryKeyConstraint("metadata_fields_pk", ["identity_id", "field"])
    .execute();

  await db.schema
    .createTable("metadata_field_candidates")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("identity_id", "text", (c) =>
      c.notNull().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("field", "text", (c) => c.notNull())
    .addColumn("value", "text", (c) => c.notNull())
    .addColumn("source_provider", "text", (c) => c.notNull())
    .addColumn("fetched_at", "text", (c) => c.notNull())
    .addColumn("confidence", "real", (c) => c.notNull())
    .addUniqueConstraint("metadata_field_candidates_key", [
      "identity_id",
      "field",
      "source_provider",
    ])
    .execute();

  // -- file inventory primitive ---------------------------------------------
  await db.schema
    .createTable("file_assets")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("path", "text", (c) => c.notNull().unique())
    // bigint: PostgreSQL `integer` is 4 bytes — media file sizes overflow it (dialect-matrix catch)
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("mtime", "text")
    .addColumn("media_info", "text") // JSON TechnicalMediaInfo when analyzed
    .addColumn("discovered_at", "text", (c) => c.notNull())
    .addColumn("verified_at", "text")
    .addColumn("missing_since", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // -- movie aggregate -------------------------------------------------------
  await db.schema
    .createTable("movies")
    .addColumn("identity_id", "text", (c) =>
      c.primaryKey().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("sort_title", "text", (c) => c.notNull())
    .addColumn("year", "integer")
    .addColumn("status", "text", (c) => c.notNull()) // announced|in_production|released|unknown
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("monitor_policy", "text") // JSON MonitorPolicy detail (future acquisition rules)
    .addColumn("added_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("movie_editions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("movie_identity_id", "text", (c) =>
      c.notNull().references("movies.identity_id").onDelete("cascade")
    )
    .addColumn("name", "text") // null = default/theatrical
    .addColumn("is_default", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("movie_editions_movie_idx")
    .on("movie_editions")
    .column("movie_identity_id")
    .execute();

  await db.schema
    .createTable("movie_edition_files")
    .addColumn("edition_id", "text", (c) =>
      c.notNull().references("movie_editions.id").onDelete("cascade")
    )
    .addColumn("file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("cascade")
    )
    .addPrimaryKeyConstraint("movie_edition_files_pk", ["edition_id", "file_asset_id"])
    .execute();

  // -- series aggregate ------------------------------------------------------
  await db.schema
    .createTable("series")
    .addColumn("identity_id", "text", (c) =>
      c.primaryKey().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("sort_title", "text", (c) => c.notNull())
    .addColumn("year", "integer")
    .addColumn("status", "text", (c) => c.notNull()) // continuing|ended|upcoming|unknown
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("monitor_policy", "text")
    .addColumn("added_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("seasons")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("series_identity_id", "text", (c) =>
      c.notNull().references("series.identity_id").onDelete("cascade")
    )
    .addColumn("season_number", "integer", (c) => c.notNull())
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addUniqueConstraint("seasons_series_number_key", ["series_identity_id", "season_number"])
    .execute();

  await db.schema
    .createTable("episodes")
    .addColumn("identity_id", "text", (c) =>
      c.primaryKey().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("series_identity_id", "text", (c) =>
      c.notNull().references("series.identity_id").onDelete("cascade")
    )
    .addColumn("season_number", "integer", (c) => c.notNull())
    .addColumn("episode_number", "integer", (c) => c.notNull())
    .addColumn("absolute_number", "integer")
    .addColumn("title", "text")
    .addColumn("air_date", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("episodes_series_number_key", [
      "series_identity_id",
      "season_number",
      "episode_number",
    ])
    .execute();

  await db.schema
    .createTable("episode_file_mappings")
    .addColumn("episode_identity_id", "text", (c) =>
      c.notNull().references("episodes.identity_id").onDelete("cascade")
    )
    .addColumn("file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("cascade")
    )
    .addPrimaryKeyConstraint("episode_file_mappings_pk", [
      "episode_identity_id",
      "file_asset_id",
    ])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of [
    "episode_file_mappings",
    "episodes",
    "seasons",
    "series",
    "movie_edition_files",
    "movie_editions",
    "movies",
    "file_assets",
    "metadata_field_candidates",
    "metadata_fields",
    "identity_conflicts",
    "title_aliases",
    "external_aliases",
    "media_identities",
  ]) {
    await db.schema.dropTable(table).execute();
  }
}
