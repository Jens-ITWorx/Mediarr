import { type Kysely } from "kysely";

/**
 * Representation model (M17, ADR 0005, REPRESENTATION_MODEL.md): first-class multi-version
 * media. Edition = content variant (existing); Representation = technical rendition slot with
 * its own quality profile, root folder and routing. Additive — existing edition/episode file
 * links stay; a default representation is backfilled at runtime so nothing regresses.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("root_folders")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("domain", "text", (c) => c.notNull()) // movie|series|music|book|comic|...
    .addColumn("path", "text", (c) => c.notNull())
    .addColumn("label", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addUniqueConstraint("root_folders_domain_path_key", ["domain", "path"])
    .execute();

  await db.schema
    .createTable("representation_profiles")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("domain", "text", (c) => c.notNull())
    .addColumn("slots", "text", (c) => c.notNull()) // JSON RepresentationSlot[]
    .addColumn("is_default", "integer", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("representation_profiles_name_domain_key", ["name", "domain"])
    .execute();

  // per-item profile assignment (nullable → falls back to library/system default)
  await db.schema.alterTable("movies").addColumn("representation_profile_id", "text").execute();
  await db.schema.alterTable("series").addColumn("representation_profile_id", "text").execute();

  // realized representation slots + their files (movie side attaches to the edition)
  await db.schema
    .createTable("movie_representations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("edition_id", "text", (c) =>
      c.notNull().references("movie_editions.id").onDelete("cascade")
    )
    .addColumn("slot_key", "text", (c) => c.notNull())
    .addColumn("quality_profile_id", "text") // null → resolve from slot definition at use
    .addColumn("root_folder_id", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull()) // wanted|filled|upgradable|unmet
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("movie_representations_edition_slot_key", ["edition_id", "slot_key"])
    .execute();
  await db.schema
    .createTable("movie_representation_files")
    .addColumn("representation_id", "text", (c) =>
      c.notNull().references("movie_representations.id").onDelete("cascade")
    )
    .addColumn("file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("cascade")
    )
    .addPrimaryKeyConstraint("movie_representation_files_pk", ["representation_id", "file_asset_id"])
    .execute();

  await db.schema
    .createTable("episode_representations")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("episode_identity_id", "text", (c) =>
      c.notNull().references("episodes.identity_id").onDelete("cascade")
    )
    .addColumn("slot_key", "text", (c) => c.notNull())
    .addColumn("quality_profile_id", "text")
    .addColumn("root_folder_id", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("episode_representations_ep_slot_key", ["episode_identity_id", "slot_key"])
    .execute();
  await db.schema
    .createTable("episode_representation_files")
    .addColumn("representation_id", "text", (c) =>
      c.notNull().references("episode_representations.id").onDelete("cascade")
    )
    .addColumn("file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("cascade")
    )
    .addPrimaryKeyConstraint("episode_representation_files_pk", ["representation_id", "file_asset_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("episode_representation_files").execute();
  await db.schema.dropTable("episode_representations").execute();
  await db.schema.dropTable("movie_representation_files").execute();
  await db.schema.dropTable("movie_representations").execute();
  await db.schema.alterTable("series").dropColumn("representation_profile_id").execute();
  await db.schema.alterTable("movies").dropColumn("representation_profile_id").execute();
  await db.schema.dropTable("representation_profiles").execute();
  await db.schema.dropTable("root_folders").execute();
}
