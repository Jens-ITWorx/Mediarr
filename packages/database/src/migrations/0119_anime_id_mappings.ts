import type { Kysely } from "kysely";

/**
 * Cross-provider anime identifiers (master TODO 350): one row per AniDB entry with the AniList,
 * MyAnimeList, TVDB (+ season) and TMDB ids that describe the same work, so an anime series added
 * through TVDB/TMDB can be matched to its AniList/AniDB identity.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("anime_id_mappings")
    .addColumn("anidb_id", "integer", (c) => c.primaryKey().notNull())
    .addColumn("anilist_id", "integer")
    .addColumn("mal_id", "integer")
    .addColumn("tvdb_id", "integer")
    .addColumn("tvdb_season", "integer")
    .addColumn("tmdb_id", "integer")
    .addColumn("kind", "text")
    .addColumn("synced_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("anime_id_mappings_tvdb_idx")
    .on("anime_id_mappings")
    .column("tvdb_id")
    .execute();
  await db.schema
    .createIndex("anime_id_mappings_tmdb_idx")
    .on("anime_id_mappings")
    .column("tmdb_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("anime_id_mappings").ifExists().execute();
}
