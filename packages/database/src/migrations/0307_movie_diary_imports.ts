import type { Kysely } from "kysely";

/** Explicit household Letterboxd history; presentation only, never deletion authority. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("movie_diary_imports")
    .addColumn("movie_id", "text", c => c.primaryKey().references("movies.identity_id").onDelete("cascade"))
    .addColumn("rating_half_stars", "integer")
    .addColumn("watched_date", "text")
    .addColumn("source_key", "text", c => c.notNull())
    .addColumn("revision", "text", c => c.notNull())
    .addColumn("imported_by", "text", c => c.notNull())
    .addColumn("imported_at", "text", c => c.notNull()).execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("movie_diary_imports").ifExists().execute();
}
