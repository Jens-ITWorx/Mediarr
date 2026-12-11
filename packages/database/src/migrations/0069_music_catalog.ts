import type { Kysely } from "kysely";

/** Observed metadata scans; never an authority to remove library albums. */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("music_catalogs")
    .addColumn("artist_identity_id", "text", (c) =>
      c.primaryKey().references("artists.identity_id").onDelete("cascade")
    )
    .addColumn("current_generation_id", "text")
    .addColumn("active_generation_id", "text")
    .addColumn("last_generation_id", "text")
    .addColumn("revision", "integer", (c) => c.notNull().defaultTo(0))
    .execute();
  await db.schema
    .createTable("music_catalog_generations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("artist_identity_id", "text", (c) =>
      c.notNull().references("artists.identity_id").onDelete("cascade")
    )
    .addColumn("artist_mbid", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("cursor", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("revision", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("provider_total", "integer")
    .addColumn("received_count", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("skipped_count", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("duplicate_count", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("job_id", "text")
    .addColumn("error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .execute();
  await db.schema
    .createIndex("music_catalog_generations_artist")
    .on("music_catalog_generations")
    .columns(["artist_identity_id"])
    .execute();
  await db.schema
    .createTable("music_catalog_entries")
    .addColumn("generation_id", "text", (c) =>
      c.notNull().references("music_catalog_generations.id").onDelete("cascade")
    )
    .addColumn("release_group_mbid", "text", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("primary_type", "text")
    .addColumn("secondary_types", "text", (c) => c.notNull())
    .addColumn("first_release_date", "text")
    .addColumn("release_year", "integer")
    .addColumn("album_type", "text", (c) => c.notNull())
    .addColumn("source_offset", "integer", (c) => c.notNull())
    .addPrimaryKeyConstraint("music_catalog_entries_pk", ["generation_id", "release_group_mbid"])
    .execute();
}
export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropTable("music_catalog_entries").execute();
  await db.schema.dropTable("music_catalog_generations").execute();
  await db.schema.dropTable("music_catalogs").execute();
}
