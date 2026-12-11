import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createIndex("music_import_fulfillments_file")
    .on("music_import_fulfillments")
    .column("file_asset_id")
    .execute();
  await db.schema
    .createIndex("rename_operations_file_plan")
    .on("rename_operations")
    .columns(["file_asset_id", "plan_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("rename_operations_file_plan").execute();
  await db.schema.dropIndex("music_import_fulfillments_file").execute();
}
