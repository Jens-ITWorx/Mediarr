import { type Kysely } from "kysely";

/** Migration center (M14): durable migration reports + generic app settings (naming overrides). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("migration_reports")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("source_app", "text", (c) => c.notNull())
    .addColumn("source_version", "text")
    .addColumn("source_location", "text", (c) => c.notNull())
    .addColumn("mode", "text", (c) => c.notNull()) // preview|apply
    .addColumn("plan", "text", (c) => c.notNull()) // REDACTED plan JSON — never raw secrets
    .addColumn("result", "text") // ApplyResult JSON when mode=apply
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();

  await db.schema
    .createTable("app_settings")
    .addColumn("key", "text", (c) => c.primaryKey())
    .addColumn("value", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("app_settings").execute();
  await db.schema.dropTable("migration_reports").execute();
}
