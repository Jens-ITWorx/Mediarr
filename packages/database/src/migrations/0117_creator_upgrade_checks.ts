import type { Kysely } from "kysely";

/**
 * Source upgrades (master TODO 15/16): when a creator subscription allows upgrades, recent items
 * are re-probed for a better format than the file holds. This records when each item was last
 * checked so a sweep never probes the same item twice in a day.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("creator_upgrade_checks")
    .addColumn("media_identity_id", "text", (c) => c.primaryKey().notNull())
    .addColumn("checked_at", "text", (c) => c.notNull())
    .addColumn("current_height", "integer")
    .addColumn("best_height", "integer")
    .addColumn("outcome", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("creator_upgrade_checks").ifExists().execute();
}
