import type { Kysely } from "kysely";

/**
 * OP082: an operator-approved, time-boxed acceptance of ONE extra (lower) quality for ONE search of
 * ONE item. The quality profile itself is never edited; the row is the visible, auditable record of
 * the exception and of what that single search did with it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("quality_relaxations")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("resource_ref", "text", (column) => column.notNull())
    .addColumn("representation_slot", "text")
    .addColumn("extra_quality", "text", (column) => column.notNull())
    .addColumn("profile_id", "text")
    .addColumn("cutoff", "text", (column) => column.notNull())
    .addColumn("actor_id", "text")
    .addColumn("status", "text", (column) => column.notNull())
    .addColumn("job_id", "text")
    .addColumn("grab_id", "text")
    .addColumn("outcome", "text")
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("expires_at", "text", (column) => column.notNull())
    .addColumn("finished_at", "text")
    .execute();
  await db.schema
    .createIndex("quality_relaxations_ref_idx")
    .on("quality_relaxations")
    .columns(["resource_ref", "created_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("quality_relaxations").execute();
}
