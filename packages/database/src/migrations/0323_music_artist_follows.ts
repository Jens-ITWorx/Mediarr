import type { Kysely } from "kysely";

/**
 * Lidarr "Monitor new items": an artist listed here gets each new MusicBrainz release group of an
 * allowed type added as a monitored album when its catalog is refreshed. `created_at` is the
 * baseline: only a catalog scan completed after it is compared against. Portable SQLite /
 * PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("music_artist_follows")
    .addColumn("artist_identity_id", "text", (c) => c.primaryKey())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("music_artist_follows").execute();
}
