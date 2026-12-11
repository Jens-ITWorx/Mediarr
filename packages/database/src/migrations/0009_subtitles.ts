import { type Kysely } from "kysely";

/** Subtitle platform (M10): language profiles, providers, artifacts with lineage. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("language_profiles")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("requirements", "text", (c) => c.notNull()) // JSON SubtitleRequirement[]
    .addColumn("audio_exclusions", "text", (c) => c.notNull()) // JSON lang[] — skip when audio already covers
    .addColumn("equivalences", "text", (c) => c.notNull()) // JSON {lang: lang[]}
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("subtitle_providers")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("kind", "text", (c) => c.notNull()) // opensubtitles|...
    .addColumn("settings", "text", (c) => c.notNull()) // JSON creds/options
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("priority", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("subtitle_artifacts")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("media_file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("language", "text", (c) => c.notNull())
    .addColumn("forced", "integer", (c) => c.notNull())
    .addColumn("hearing_impaired", "integer", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull()) // embedded|external
    .addColumn("origin", "text", (c) => c.notNull()) // original|extracted|downloaded|synced|translated
    .addColumn("parent_artifact_id", "text") // lineage — a derivative always points at its source
    .addColumn("path", "text") // external files
    .addColumn("stream_index", "integer") // embedded streams
    .addColumn("provider", "text")
    .addColumn("score", "integer")
    .addColumn("format", "text") // srt|ass|...
    .addColumn("superseded_at", "text") // replaced by an upgrade; file kept as backup
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("subtitle_artifacts_media_idx")
    .on("subtitle_artifacts")
    .columns(["media_file_asset_id", "language"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["subtitle_artifacts", "subtitle_providers", "language_profiles"]) {
    await db.schema.dropTable(t).execute();
  }
}
