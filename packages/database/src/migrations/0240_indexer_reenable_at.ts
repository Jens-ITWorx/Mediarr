import type { Kysely } from "kysely";

/**
 * ST051: an indexer switched off "for 24 hours" or "for 7 days" records when it comes back. The
 * `indexers.reenable` scheduled job switches it on again once that moment has passed; switching it
 * on or off by hand clears the moment. NULL = no automatic return. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("indexers").addColumn("reenable_at", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("indexers").dropColumn("reenable_at").execute();
}
