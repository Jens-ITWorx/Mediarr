import { sql, PostgresAdapter, type Kysely } from "kysely";

/** Additive ownership only. No legacy classification, active slot or changed receipt row shape. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createIndex("music_tracks_id_edition_key")
    .on("tracks")
    .columns(["id", "album_edition_id"])
    .unique()
    .execute();
  await db.schema
    .createTable("music_representations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("edition_id", "text", (c) =>
      c.notNull().references("album_editions.id").onDelete("restrict")
    )
    .addColumn("slot_key", "text", (c) => c.notNull())
    .addColumn("profile_id", "text", (c) =>
      c.notNull().references("representation_profiles.id").onDelete("restrict")
    )
    .addColumn("root_folder_id", "text", (c) =>
      c.notNull().references("root_folders.id").onDelete("restrict")
    )
    .addColumn("audio_target", "text", (c) => c.notNull())
    .addColumn("configuration_revision", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addUniqueConstraint("music_representations_edition_slot", ["edition_id", "slot_key"])
    .addUniqueConstraint("music_representations_id_edition", ["id", "edition_id"])
    .addCheckConstraint("music_representations_prepared_only", sql`status = 'prepared'`)
    .execute();
  await db.schema
    .createTable("music_representation_files")
    .addColumn("representation_id", "text", (c) => c.notNull())
    .addColumn("edition_id", "text", (c) => c.notNull())
    .addColumn("track_id", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("restrict")
    )
    .addPrimaryKeyConstraint("music_representation_track", ["representation_id", "track_id"])
    .addForeignKeyConstraint(
      "music_representation_file_slot",
      ["representation_id", "edition_id"],
      "music_representations",
      ["id", "edition_id"],
      (c) => c.onDelete("restrict")
    )
    .addForeignKeyConstraint(
      "music_representation_file_track",
      ["track_id", "edition_id"],
      "tracks",
      ["id", "album_edition_id"],
      (c) => c.onDelete("restrict")
    )
    .execute();
  await db.schema
    .createIndex("music_representation_file_asset")
    .on("music_representation_files")
    .column("file_asset_id")
    .execute();
  await db.schema
    .createIndex("music_representation_profile")
    .on("music_representations")
    .column("profile_id")
    .execute();
  await db.schema
    .createIndex("music_representation_root")
    .on("music_representations")
    .column("root_folder_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(down);
  if (db.getExecutor().adapter instanceof PostgresAdapter)
    await sql`lock table music_representations, music_representation_files in access exclusive mode nowait`.execute(
      db
    );
  // A rollback must never erase newly registered ownership while leaving its files behind.
  const referenced = await sql<{
    present: number;
  }>`select 1 as present from music_representations limit 1`.execute(db);
  const files = await sql<{
    present: number;
  }>`select 1 as present from music_representation_files limit 1`.execute(db);
  if (referenced.rows.length || files.rows.length)
    throw new Error("Music representation ownership must be resolved before rollback");
  await db.schema.dropTable("music_representation_files").execute();
  await db.schema.dropTable("music_representations").execute();
  await db.schema.dropIndex("music_tracks_id_edition_key").execute();
}
