import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("movie_file_assignments")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("movie_identity_id", "text", (c) =>
      c.notNull().references("movies.identity_id").onDelete("cascade")
    )
    .addColumn("revision", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("movie_file_assignments_movie")
    .on("movie_file_assignments")
    .column("movie_identity_id")
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("movie_file_assignments").execute();
}
