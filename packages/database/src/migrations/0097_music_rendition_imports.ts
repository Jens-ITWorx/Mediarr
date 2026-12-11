import { PostgresAdapter, sql, type Kysely } from "kysely";

/** Separate slot anchors preserve all existing v1 fulfillment and execution row shapes. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("music_rendition_imports")
    .addColumn("plan_id", "text", (c) =>
      c.primaryKey().references("music_import_fulfillments.plan_id").onDelete("restrict")
    )
    .addColumn("representation_id", "text", (c) => c.notNull())
    .addColumn("edition_id", "text", (c) => c.notNull())
    .addColumn("track_id", "text", (c) => c.notNull())
    .addForeignKeyConstraint(
      "music_rendition_import_slot",
      ["representation_id", "edition_id"],
      "music_representations",
      ["id", "edition_id"],
      (c) => c.onDelete("restrict")
    )
    .addForeignKeyConstraint(
      "music_rendition_import_track",
      ["track_id", "edition_id"],
      "tracks",
      ["id", "album_edition_id"],
      (c) => c.onDelete("restrict")
    )
    .execute();
  await db.schema
    .createIndex("music_rendition_import_scope")
    .on("music_rendition_imports")
    .columns(["representation_id", "track_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(down);
  if (db.getExecutor().adapter instanceof PostgresAdapter)
    await sql`lock table music_rendition_imports in access exclusive mode nowait`.execute(db);
  const rows = await sql`select 1 from music_rendition_imports limit 1`.execute(db);
  if (rows.rows.length)
    throw new Error("Music rendition import receipts must be resolved before rollback");
  await db.schema.dropTable("music_rendition_imports").execute();
}
