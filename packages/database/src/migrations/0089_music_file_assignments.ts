import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createIndex("track_file_mappings_file_asset")
    .on("track_file_mappings")
    .column("file_asset_id")
    .execute();
  await db.schema
    .createTable("music_file_assignments")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("album_identity_id", "text", (c) =>
      c.notNull().references("album_groups.identity_id").onDelete("restrict")
    )
    .addColumn("edition_id", "text", (c) =>
      c.notNull().references("album_editions.id").onDelete("restrict")
    )
    .addColumn("revision", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("music_file_assignments_album")
    .on("music_file_assignments")
    .column("album_identity_id")
    .execute();
  await db.schema
    .createIndex("music_file_assignments_edition")
    .on("music_file_assignments")
    .column("edition_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("track_file_mappings_file_asset").execute();
  await db.schema.dropTable("music_file_assignments").execute();
}
