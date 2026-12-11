import type { Kysely } from "kysely";

/**
 * FE092 (owner decision 2026-11-11): watched state read from the operator's linked Trakt account,
 * per movie or episode identity. Presentation only, like media-server play states.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("trakt_watched")
    .addColumn("identity_id", "text", (c) => c.primaryKey())
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("last_watched_at", "text")
    .addColumn("plays", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("synced_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("trakt_watched").ifExists().execute();
}
