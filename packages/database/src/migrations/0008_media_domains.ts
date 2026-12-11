import { type Kysely } from "kysely";

/**
 * Deep media domains (M09): music, books/audiobooks, comics, manga, ROMs, online video,
 * courses, adult — each with its DOMAIN_MODEL.md shape (no generic folders) — plus list/
 * watchlist sources and import-quality tracking on the file inventory.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // quality decided at import time (upgrade decisions read this, not a filename re-parse)
  await db.schema.alterTable("file_assets").addColumn("import_quality", "text").execute();

  // -- music: Artist → AlbumGroup → AlbumEdition → Disc/Track → TrackFileMapping ------------
  await db.schema
    .createTable("artists")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("sort_name", "text", (c) => c.notNull())
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("added_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("album_groups") // the abstract album/work
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("artist_identity_id", "text", (c) => c.notNull().references("artists.identity_id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("release_year", "integer")
    .addColumn("album_type", "text", (c) => c.notNull()) // album|ep|single|compilation|live
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("album_editions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("album_group_identity_id", "text", (c) => c.notNull().references("album_groups.identity_id").onDelete("cascade"))
    .addColumn("name", "text") // null = standard; "Deluxe", "Remaster 2019"
    .addColumn("is_default", "integer", (c) => c.notNull())
    .addColumn("disc_count", "integer", (c) => c.notNull())
    .addColumn("external_release_id", "text") // MusicBrainz release id etc.
    .execute();

  await db.schema
    .createTable("tracks")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("album_edition_id", "text", (c) => c.notNull().references("album_editions.id").onDelete("cascade"))
    .addColumn("disc_number", "integer", (c) => c.notNull())
    .addColumn("track_number", "integer", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("recording_external_id", "text") // MusicBrainz recording id
    .addColumn("duration_seconds", "integer")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addUniqueConstraint("tracks_edition_disc_track_key", ["album_edition_id", "disc_number", "track_number"])
    .execute();

  await db.schema
    .createTable("track_file_mappings")
    .addColumn("track_id", "text", (c) => c.notNull().references("tracks.id").onDelete("cascade"))
    .addColumn("file_asset_id", "text", (c) => c.notNull().references("file_assets.id").onDelete("cascade"))
    .addPrimaryKeyConstraint("track_file_mappings_pk", ["track_id", "file_asset_id"])
    .execute();

  // -- books/audiobooks: Author → Work → Edition → FormatAsset ------------------------------
  await db.schema
    .createTable("authors")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("sort_name", "text", (c) => c.notNull())
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("added_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("works")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("author_identity_id", "text", (c) => c.notNull().references("authors.identity_id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("series_name", "text")
    .addColumn("series_position", "real")
    .addColumn("first_published_year", "integer")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("book_editions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("work_identity_id", "text", (c) => c.notNull().references("works.identity_id").onDelete("cascade"))
    .addColumn("isbn", "text") // identifies the EDITION, never the work (DOMAIN_MODEL)
    .addColumn("language", "text")
    .addColumn("edition_name", "text")
    .addColumn("kind", "text", (c) => c.notNull()) // ebook|audiobook|print-ref
    .addColumn("narrator", "text") // audiobooks
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("edition_format_assets")
    .addColumn("edition_id", "text", (c) => c.notNull().references("book_editions.id").onDelete("cascade"))
    .addColumn("file_asset_id", "text", (c) => c.notNull().references("file_assets.id").onDelete("cascade"))
    .addColumn("format", "text", (c) => c.notNull()) // epub|mobi|pdf|azw3|m4b|mp3-part
    .addColumn("part_number", "integer") // multi-part audiobooks
    .addPrimaryKeyConstraint("edition_format_assets_pk", ["edition_id", "file_asset_id"])
    .execute();

  // -- comics: Series → Volume → Issue ------------------------------------------------------
  await db.schema
    .createTable("comic_series")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("publisher", "text")
    .addColumn("start_year", "integer")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("comic_issues")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("series_identity_id", "text", (c) => c.notNull().references("comic_series.identity_id").onDelete("cascade"))
    .addColumn("volume_number", "integer")
    .addColumn("issue_number", "real", (c) => c.notNull()) // #12.1 annuals etc.
    .addColumn("kind", "text", (c) => c.notNull()) // issue|one-shot|tpb|annual
    .addColumn("title", "text")
    .addColumn("external_id", "text") // ComicVine issue id
    .addColumn("story_arc", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("file_asset_id", "text") // single file per issue
    .execute();

  // -- manga: Series → Chapter with SOURCE identity ----------------------------------------
  await db.schema
    .createTable("manga_series")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("manga_chapters")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("series_identity_id", "text", (c) => c.notNull().references("manga_series.identity_id").onDelete("cascade"))
    .addColumn("chapter_number", "real", (c) => c.notNull()) // 10.5 decimals are real
    .addColumn("volume_number", "integer")
    .addColumn("title", "text")
    .addColumn("source_key", "text", (c) => c.notNull()) // mangadex|local|... multi-source identity
    .addColumn("source_chapter_id", "text")
    .addColumn("language", "text")
    .addColumn("scanlation_group", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("file_asset_id", "text")
    .addUniqueConstraint("manga_chapters_source_key", ["series_identity_id", "source_key", "chapter_number", "language"])
    .execute();

  // -- ROMs: Platform → Game → Edition/Region → files --------------------------------------
  await db.schema
    .createTable("game_platforms")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("maker", "text")
    .execute();

  await db.schema
    .createTable("games")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("platform_id", "text", (c) => c.notNull().references("game_platforms.id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("game_editions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("game_identity_id", "text", (c) => c.notNull().references("games.identity_id").onDelete("cascade"))
    .addColumn("region", "text") // USA|EUR|JPN|World
    .addColumn("revision", "text")
    .addColumn("disc_number", "integer")
    .addColumn("file_asset_id", "text")
    .execute();

  // -- online video: Source/Creator → Video -------------------------------------------------
  await db.schema
    .createTable("video_sources")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("site", "text", (c) => c.notNull()) // youtube|...
    .addColumn("creator_name", "text", (c) => c.notNull())
    .addColumn("source_url", "text", (c) => c.notNull()) // channel/playlist URL identity
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("videos")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("source_identity_id", "text", (c) => c.notNull().references("video_sources.identity_id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("external_video_id", "text") // e.g. YouTube video id — re-acquisition identity
    .addColumn("published_at", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("file_asset_id", "text")
    .addUniqueConstraint("videos_source_external_key", ["source_identity_id", "external_video_id"])
    .execute();

  // -- courses: Course → Module → Lesson ----------------------------------------------------
  await db.schema
    .createTable("courses")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("site", "text")
    .addColumn("creator", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("course_lessons")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("course_identity_id", "text", (c) => c.notNull().references("courses.identity_id").onDelete("cascade"))
    .addColumn("module_name", "text")
    .addColumn("module_position", "integer")
    .addColumn("lesson_position", "integer", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text")
    .execute();

  // -- adult (optional domain; RBAC boundaries live at the API layer) ----------------------
  await db.schema
    .createTable("adult_scenes")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("studio", "text")
    .addColumn("site", "text")
    .addColumn("release_date", "text")
    .addColumn("performers", "text") // JSON string[]
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("file_asset_id", "text")
    .execute();

  // -- identity-aware list/watchlist sources ------------------------------------------------
  await db.schema
    .createTable("list_sources")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("kind", "text", (c) => c.notNull()) // trakt|plex-watchlist|mdblist|generic
    .addColumn("domain", "text", (c) => c.notNull()) // target media domain
    .addColumn("url", "text")
    .addColumn("settings", "text", (c) => c.notNull())
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("policy", "text", (c) => c.notNull()) // JSON {addMonitored, tag, ...} — NO delete options exist
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("list_items")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("source_id", "text", (c) => c.notNull().references("list_sources.id").onDelete("cascade"))
    .addColumn("external_key", "text", (c) => c.notNull()) // provider id or normalized title-key
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("year", "integer")
    .addColumn("resolved_identity_id", "text") // linked Mediarr identity once matched/created
    .addColumn("first_seen_at", "text", (c) => c.notNull())
    .addColumn("last_seen_at", "text", (c) => c.notNull())
    .addColumn("absent_since", "text") // set when the remote list dropped it — NEVER a delete
    .addUniqueConstraint("list_items_source_key", ["source_id", "external_key"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of [
    "list_items",
    "list_sources",
    "adult_scenes",
    "course_lessons",
    "courses",
    "videos",
    "video_sources",
    "game_editions",
    "games",
    "game_platforms",
    "manga_chapters",
    "manga_series",
    "comic_issues",
    "comic_series",
    "edition_format_assets",
    "book_editions",
    "works",
    "authors",
    "track_file_mappings",
    "tracks",
    "album_editions",
    "album_groups",
    "artists",
  ]) {
    await db.schema.dropTable(t).execute();
  }
  await db.schema.alterTable("file_assets").dropColumn("import_quality").execute();
}
