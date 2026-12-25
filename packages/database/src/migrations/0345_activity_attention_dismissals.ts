import type { Kysely } from "kysely";

/**
 * Activity Attention dismissals: an administrator acknowledges a finished failure (a failed grab,
 * job or transfer, a dead notification) so it leaves the Attention tab. Keyed by the activity id
 * (`grab:<id>`, `job:<id>`, ...); the source rows stay untouched and History keeps showing them.
 * Additive only. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("activity_attention_dismissals")
    .addColumn("activity_id", "text", (c) => c.primaryKey())
    .addColumn("dismissed_at", "text", (c) => c.notNull())
    .addColumn("dismissed_by", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("activity_attention_dismissals").execute();
}
