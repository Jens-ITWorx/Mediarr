import type { Kysely } from "kysely";

/**
 * ST119 (owner decision 2026-11-11): the operator's review of migration "decision required" notes
 * (handled / later), bound to the exact note text of one source instance. A changed note is a new
 * note and needs a new review. Records review only; changes no configuration or media.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("migration_conflict_reviews")
    .addColumn("source_location", "text", (c) => c.notNull())
    .addColumn("area", "text", (c) => c.notNull())
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("reason_hash", "text", (c) => c.notNull())
    .addColumn("state", "text", (c) => c.notNull())
    .addColumn("actor_id", "text")
    .addColumn("reviewed_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("migration_conflict_reviews_pk", ["source_location", "area", "name", "reason_hash"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("migration_conflict_reviews").ifExists().execute();
}
