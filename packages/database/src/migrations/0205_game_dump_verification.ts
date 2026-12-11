import type { Kysely } from "kysely";

/**
 * OM092: verify game dumps against No-Intro / Redump DAT files the operator supplies. A DAT is
 * imported locally (never downloaded); its ROM hashes are stored here and a game file's own
 * CRC32/SHA-1 (read-only hashing) is matched against them. Nothing here touches a media file.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("game_dat_files")
    .addColumn("id", "text", (c) => c.primaryKey())
    // the DAT header name, e.g. "Nintendo - Game Boy"; a re-import with the same name replaces it
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("description", "text")
    .addColumn("version", "text")
    .addColumn("source", "text", (c) => c.notNull())
    .addColumn("file_name", "text")
    .addColumn("sha256", "text", (c) => c.notNull())
    .addColumn("rom_count", "integer", (c) => c.notNull())
    .addColumn("imported_at", "text", (c) => c.notNull())
    .addColumn("imported_by", "text")
    .execute();

  await db.schema
    .createTable("game_dat_roms")
    .addColumn("dat_id", "text", (c) =>
      c.notNull().references("game_dat_files.id").onDelete("cascade")
    )
    .addColumn("game_name", "text", (c) => c.notNull())
    .addColumn("rom_name", "text", (c) => c.notNull())
    .addColumn("rom_name_lower", "text", (c) => c.notNull())
    .addColumn("size_bytes", "bigint")
    .addColumn("crc32", "text")
    .addColumn("md5", "text")
    .addColumn("sha1", "text")
    .execute();
  await db.schema.createIndex("game_dat_roms_sha1").on("game_dat_roms").column("sha1").execute();
  await db.schema
    .createIndex("game_dat_roms_crc_size")
    .on("game_dat_roms")
    .columns(["crc32", "size_bytes"])
    .execute();
  await db.schema
    .createIndex("game_dat_roms_name")
    .on("game_dat_roms")
    .column("rom_name_lower")
    .execute();
  await db.schema.createIndex("game_dat_roms_dat").on("game_dat_roms").column("dat_id").execute();

  await db.schema
    .createTable("game_dump_checks")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().references("file_assets.id").onDelete("cascade")
    )
    // the file identity the hashes belong to; a changed size or mtime means hash again
    .addColumn("size_bytes", "bigint", (c) => c.notNull())
    .addColumn("mtime", "text")
    .addColumn("crc32", "text")
    .addColumn("sha1", "text")
    .addColumn("checked_at", "text", (c) => c.notNull())
    .addColumn("note", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("game_dump_checks").ifExists().execute();
  await db.schema.dropTable("game_dat_roms").ifExists().execute();
  await db.schema.dropTable("game_dat_files").ifExists().execute();
}
