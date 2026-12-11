import { type Kysely } from "kysely";

/**
 * Comics domain (M23, Mylar3-class). The CANONICAL model is Mediarr's own — series, issues, story
 * arcs, reading lists — NOT ComicVine's object hierarchy (which is only metadata evidence via the
 * MetadataProvider + identity graph). The domain is fully usable with cached/local/manual metadata
 * when ComicVine is unavailable. Issue identifiers are stored as RAW STRINGS plus a derived sort
 * key (decimals/negatives/non-numeric/annuals/one-shots are all first-class). Manga is a SEPARATE
 * domain path (AniList-preferred) and is intentionally not modeled here.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // Replace the M09 stub (integer issue_number, no sort key/decimals, no reading lists) with the
  // full Mylar3-class model. The stub had no repositories/routes/data, so this is a clean swap.
  await db.schema.dropTable("comic_issues").ifExists().execute();
  await db.schema.dropTable("comic_series").ifExists().execute();

  // A comic series (identity kind "comic-series"). ComicVine ids live in external_aliases; field
  // provenance/locks live in metadata_fields — this table holds domain-shaped columns + policy.
  await db.schema
    .createTable("comic_series")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("sort_title", "text", (c) => c.notNull())
    .addColumn("publisher", "text")
    .addColumn("start_year", "integer")
    .addColumn("description", "text")
    .addColumn("cover_url", "text")
    .addColumn("status", "text", (c) => c.notNull().defaultTo("unknown")) // ongoing|ended|cancelled|unknown
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("monitor_new_issues", "integer", (c) => c.notNull().defaultTo(1)) // weekly-pull behavior
    .addColumn("root_folder", "text")
    .addColumn("total_issues", "integer") // publisher-declared count when known (evidence)
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // An individual issue (identity kind "comic-issue"). issue_identifier is verbatim; issue_sort_key
  // orders the series naturally; issue_number is the numeric value when one exists (else null).
  await db.schema
    .createTable("comic_issues")
    .addColumn("identity_id", "text", (c) => c.primaryKey().references("media_identities.id").onDelete("cascade"))
    .addColumn("series_identity_id", "text", (c) => c.notNull().references("comic_series.identity_id").onDelete("cascade"))
    .addColumn("issue_identifier", "text", (c) => c.notNull()) // raw, e.g. "1", "1.5", "-1", "½", "Annual 2"
    .addColumn("issue_sort_key", "text", (c) => c.notNull())
    .addColumn("issue_number", "real") // numeric value or null (non-numeric/named)
    .addColumn("issue_kind", "text", (c) => c.notNull().defaultTo("numbered")) // numbered|annual|special|one-shot|collected|named
    .addColumn("edition_type", "text", (c) => c.notNull().defaultTo("single")) // single|annual|one-shot|tpb|hardcover|omnibus
    .addColumn("title", "text")
    .addColumn("cover_date", "text")
    .addColumn("store_date", "text")
    .addColumn("description", "text")
    .addColumn("cover_url", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("wanted", "integer", (c) => c.notNull().defaultTo(0)) // missing + monitored -> wanted
    .addColumn("file_asset_id", "text", (c) => c.references("file_assets.id").onDelete("set null"))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("comic_issues_series_idx")
    .on("comic_issues")
    .columns(["series_identity_id", "issue_sort_key"])
    .execute();
  // one row per (series, issue identifier)
  await db.schema
    .createIndex("comic_issues_unique_idx")
    .on("comic_issues")
    .columns(["series_identity_id", "issue_identifier"])
    .unique()
    .execute();

  // Story arcs (crossovers/events). Members may reference an existing issue identity OR a
  // not-yet-created (series_title, issue_identifier) descriptor so an arc can be complete before
  // every issue exists in the library.
  await db.schema
    .createTable("comic_story_arcs")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("publisher", "text")
    .addColumn("description", "text")
    .addColumn("external_ref", "text") // e.g. comicvine story_arc id (evidence, optional)
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("comic_arc_issues")
    .addColumn("arc_id", "text", (c) => c.notNull().references("comic_story_arcs.id").onDelete("cascade"))
    .addColumn("position", "integer", (c) => c.notNull())
    .addColumn("issue_identity_id", "text", (c) => c.references("comic_issues.identity_id").onDelete("set null"))
    .addColumn("series_title", "text", (c) => c.notNull()) // descriptor for unresolved members
    .addColumn("issue_identifier", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("comic_arc_issues_pk", ["arc_id", "position"])
    .execute();

  // Reading lists (incl. imported .cbl ComicBookLover lists). Same resolved-or-descriptor model.
  await db.schema
    .createTable("comic_reading_lists")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("description", "text")
    .addColumn("source", "text", (c) => c.notNull().defaultTo("manual")) // manual|cbl
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("comic_reading_list_items")
    .addColumn("list_id", "text", (c) => c.notNull().references("comic_reading_lists.id").onDelete("cascade"))
    .addColumn("position", "integer", (c) => c.notNull())
    .addColumn("issue_identity_id", "text", (c) => c.references("comic_issues.identity_id").onDelete("set null"))
    .addColumn("series_title", "text", (c) => c.notNull())
    .addColumn("issue_identifier", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("comic_reading_list_items_pk", ["list_id", "position"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("comic_reading_list_items").execute();
  await db.schema.dropTable("comic_reading_lists").execute();
  await db.schema.dropTable("comic_arc_issues").execute();
  await db.schema.dropTable("comic_story_arcs").execute();
  await db.schema.dropTable("comic_issues").execute();
  await db.schema.dropTable("comic_series").execute();

  // restore the M09 stub tables so this migration is reversible to the 0008 schema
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
    .addColumn("issue_number", "real", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("title", "text")
    .addColumn("external_id", "text")
    .addColumn("story_arc", "text")
    .addColumn("monitored", "integer", (c) => c.notNull())
    .addColumn("file_asset_id", "text")
    .execute();
}
