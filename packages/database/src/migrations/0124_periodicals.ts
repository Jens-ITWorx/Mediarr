import { type Kysely } from "kysely";

/**
 * Periodicals (master TODO 358): Publication → Volume → Issue → Edition → File. A publication is
 * a recurring feed (RSS or Atom) whose items carry a PDF, EPUB or CBZ enclosure. Like podcasts it
 * composes the ONE monitor machinery (a monitorable_source of kind "periodical"), the durable job
 * engine, the journaled import and the shared attachment deletion path. A volume groups issues
 * (by year unless the feed says otherwise); the issue's edition is the format of its one file.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("periodical_publications")
    .addColumn("identity_id", "text", (c) =>
      c.primaryKey().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("publisher", "text")
    .addColumn("description", "text")
    .addColumn("language", "text")
    .addColumn("feed_url", "text", (c) => c.notNull().unique())
    .addColumn("feed_etag", "text")
    .addColumn("feed_last_modified", "text")
    .addColumn("root_folder", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    // JSON array of accepted formats ("pdf" | "epub" | "cbz"); items in other formats are listed, never fetched
    .addColumn("formats", "text", (c) => c.notNull().defaultTo('["pdf","epub","cbz"]'))
    // retention: keep the newest N downloaded issues (null = keep all)
    .addColumn("retention_keep_latest", "integer")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("periodical_volumes")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("publication_identity_id", "text", (c) =>
      c.notNull().references("periodical_publications.identity_id").onDelete("cascade")
    )
    .addColumn("label", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("periodical_volumes_label_idx")
    .on("periodical_volumes")
    .columns(["publication_identity_id", "label"])
    .unique()
    .execute();

  await db.schema
    .createTable("periodical_issues")
    .addColumn("identity_id", "text", (c) =>
      c.primaryKey().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("publication_identity_id", "text", (c) =>
      c.notNull().references("periodical_publications.identity_id").onDelete("cascade")
    )
    .addColumn("volume_id", "text", (c) =>
      c.notNull().references("periodical_volumes.id").onDelete("cascade")
    )
    .addColumn("guid", "text", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("published_at", "text")
    .addColumn("enclosure_url", "text")
    .addColumn("enclosure_type", "text")
    .addColumn("enclosure_length", "integer")
    // the edition: the format of the issue's file ("pdf" | "epub" | "cbz"), null until known
    .addColumn("format", "text")
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("wanted", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("file_asset_id", "text", (c) => c.references("file_assets.id").onDelete("set null"))
    .addColumn("last_attempt_at", "text")
    .addColumn("last_error", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("periodical_issues_guid_idx")
    .on("periodical_issues")
    .columns(["publication_identity_id", "guid"])
    .unique()
    .execute();
  await db.schema
    .createIndex("periodical_issues_published_idx")
    .on("periodical_issues")
    .columns(["publication_identity_id", "published_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("periodical_issues").ifExists().execute();
  await db.schema.dropTable("periodical_volumes").ifExists().execute();
  await db.schema.dropTable("periodical_publications").ifExists().execute();
}
