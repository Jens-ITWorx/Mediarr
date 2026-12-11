import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("music_import_fulfillments")
    .addColumn("plan_id", "text", (c) =>
      c.primaryKey().references("import_plans.id").onDelete("restrict")
    )
    .addColumn("transfer_id", "text", (c) => c.notNull())
    .addColumn("edition_id", "text", (c) => c.notNull())
    .addColumn("track_id", "text", (c) => c.notNull())
    .addColumn("payload", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .execute();
  // Historical intents survive catalog edits; active intents are checked under edition admission.
  await db.schema
    .createIndex("music_import_fulfillments_edition_status")
    .on("music_import_fulfillments")
    .columns(["edition_id", "status"])
    .execute();
  await db.schema
    .createIndex("music_import_fulfillments_transfer")
    .on("music_import_fulfillments")
    .column("transfer_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("music_import_fulfillments").execute();
}
