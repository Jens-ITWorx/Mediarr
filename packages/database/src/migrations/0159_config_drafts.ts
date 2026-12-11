import type { Kysely } from "kysely";

/**
 * ST004: settings changes prepared while Observe holds every mutation. A draft applies nothing; it
 * is applied later through the normal guarded route, with the base revision it was made against.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("config_drafts")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("actor_id", "text")
    .addColumn("kind", "text", (column) => column.notNull())
    .addColumn("target_id", "text", (column) => column.notNull())
    .addColumn("label", "text", (column) => column.notNull())
    .addColumn("payload", "text", (column) => column.notNull())
    .addColumn("base_revision", "text")
    .addColumn("state", "text", (column) => column.notNull())
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("updated_at", "text", (column) => column.notNull())
    .addColumn("applied_at", "text")
    .execute();
  await db.schema
    .createIndex("config_drafts_state_idx")
    .on("config_drafts")
    .columns(["state", "updated_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("config_drafts").execute();
}
