import type { Kysely } from "kysely";

/**
 * OP088: a manual block can be temporary ("30 days"): `expires_at` is when it stops blocking. Null
 * keeps the old meaning, a block until someone removes it. An expired row no longer blocks and is
 * closed (removed_at set) the next time the same release is blocked again. Portable SQLite /
 * PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("release_blocklist").addColumn("expires_at", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("release_blocklist").dropColumn("expires_at").execute();
}
