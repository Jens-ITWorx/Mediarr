import { PostgresAdapter, sql, type Kysely } from "kysely";

/** Durable original-target intent only; legacy journals never infer recovery authority. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("book_import_fulfillments")
    .addColumn("plan_id", "text", (c) =>
      c.primaryKey().notNull().references("import_plans.id").onDelete("restrict")
    )
    .addColumn("edition_id", "text", (c) => c.notNull())
    .addColumn("format", "text", (c) => c.notNull())
    .addColumn("payload", "text", (c) => c.notNull())
    .addColumn("materialized_root", "text")
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .addCheckConstraint(
      "book_import_fulfillments_format",
      sql`format in ('epub','pdf','mobi','azw3')`
    )
    .addCheckConstraint("book_import_fulfillments_status", sql`status in ('pending','completed')`)
    .execute();
  // Keep original Edition/asset IDs even if their canonical catalog rows no longer exist.
  await db.schema
    .createIndex("book_import_fulfillments_edition_status")
    .on("book_import_fulfillments")
    .columns(["edition_id", "status"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(down);
  if (db.getExecutor().adapter instanceof PostgresAdapter)
    await sql`lock table book_import_fulfillments in access exclusive mode nowait`.execute(db);
  const retained = await sql`select 1 from book_import_fulfillments limit 1`.execute(db);
  if (retained.rows.length)
    throw new Error(
      "Book import intents retain recovery evidence; downgrade requires a pre-intent backup"
    );
  await db.schema.dropTable("book_import_fulfillments").execute();
}
