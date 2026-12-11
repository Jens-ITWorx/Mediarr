import type { Kysely } from "kysely";

/**
 * OP121: a short history per release of what an operator did about a download problem — blocked,
 * forgiven, searched again, recovery reset — with when and by whom. Before this, forgiving reset
 * the strike row in place and left no trace, so "did I already try this?" had no answer. Only
 * Mediarr's own bookkeeping; never a file. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("release_action_history")
    .addColumn("id", "text", (c) => c.primaryKey())
    // the exact release (title + indexer) the action was about; null for item-level actions
    .addColumn("fingerprint", "text")
    .addColumn("release_title", "text")
    .addColumn("resource_ref", "text")
    // blocked | forgiven | rehunt | rehunt_cleared
    .addColumn("action", "text", (c) => c.notNull())
    .addColumn("actor_user_id", "text")
    .addColumn("occurred_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("release_action_history_fingerprint_idx")
    .on("release_action_history")
    .columns(["fingerprint", "occurred_at"])
    .execute();
  await db.schema
    .createIndex("release_action_history_resource_idx")
    .on("release_action_history")
    .columns(["resource_ref", "occurred_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("release_action_history").ifExists().execute();
}
