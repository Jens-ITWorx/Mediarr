import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("series_file_assignments")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("series_identity_id", "text", (c) =>
      c.notNull().references("series.identity_id").onDelete("cascade")
    )
    .addColumn("revision", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("series_file_assignments_series")
    .on("series_file_assignments")
    .column("series_identity_id")
    .execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("series_file_assignments").execute();
}
