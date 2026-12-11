import type { Kysely } from "kysely";

/** FS073: durable admission accounting; an attempt intent is not evidence of an external transfer. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("video_upgrade_budget_reservations")
    .addColumn("grab_id", "text", c => c.primaryKey().references("grabs.id").onDelete("restrict"))
    .addColumn("resource_ref", "text", c => c.notNull())
    .addColumn("representation_slot_id", "text")
    .addColumn("representation_slot_key", "text")
    .addColumn("week_start", "text", c => c.notNull())
    .addColumn("reserved_bytes", "bigint", c => c.notNull())
    .addColumn("observed_bytes", "bigint")
    .addColumn("observation_at", "text")
    .addColumn("observation_binding", "text")
    .addColumn("state", "text", c => c.notNull())
    .addColumn("witness", "text", c => c.notNull())
    .addColumn("reserved_at", "text", c => c.notNull())
    .addColumn("attempted_at", "text")
    .addColumn("released_at", "text")
    .addColumn("updated_at", "text", c => c.notNull()).execute();
  await db.schema.createIndex("video_upgrade_budget_week_state_idx")
    .on("video_upgrade_budget_reservations").columns(["week_start", "state"]).execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("video_upgrade_budget_reservations").ifExists().execute();
}
