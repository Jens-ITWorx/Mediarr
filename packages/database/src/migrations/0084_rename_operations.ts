import type { Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("rename_operations")
    .addColumn("plan_id", "text", (c) =>
      c.primaryKey().references("import_plans.id").onDelete("restrict")
    )
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("file_asset_id", "text", (c) => c.notNull())
    .addColumn("active_file_asset_id", "text", (c) => c.unique())
    .addColumn("payload", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("error", "text")
    .addColumn("actor_id", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("rename_operations_resource")
    .on("rename_operations")
    .columns(["resource_ref", "created_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("rename_operations").execute();
}
