import type { Kysely } from "kysely";

/**
 * The medium of each disc of a music edition ("CD", "Digital Media", "Vinyl"), as a JSON array
 * indexed by disc number - 1 (null where unknown). Filled from disc folders such as "CD 02" and
 * from MusicBrainz release media. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("album_editions").addColumn("media_formats", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("album_editions").dropColumn("media_formats").execute();
}
