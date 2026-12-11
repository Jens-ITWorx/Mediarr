import type { Kysely } from "kysely";

/**
 * Translation endpoints are a separate provider class from subtitle search/download sources. Keeping
 * their health and encrypted settings in a dedicated table prevents a translator from being mistaken
 * for a subtitle catalogue adapter at runtime.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .createTable("subtitle_translation_providers")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("name", "text", (column) => column.notNull().unique())
    .addColumn("kind", "text", (column) => column.notNull())
    .addColumn("config_revision", "text", (column) => column.notNull())
    .addColumn("settings", "text", (column) => column.notNull())
    .addColumn("enabled", "integer", (column) => column.notNull())
    .addColumn("priority", "integer", (column) => column.notNull())
    .addColumn("last_health", "text")
    .addColumn("last_health_at", "text")
    .addColumn("last_success_at", "text")
    .addColumn("last_failure_at", "text")
    .addColumn("last_error", "text")
    .addColumn("consecutive_failures", "integer", (column) => column.notNull().defaultTo(0))
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("updated_at", "text", (column) => column.notNull())
    .execute();
  await db.schema
    .createIndex("subtitle_translation_providers_enabled_priority_idx")
    .on("subtitle_translation_providers")
    .columns(["enabled", "priority", "id"])
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.dropTable("subtitle_translation_providers").execute();
}
