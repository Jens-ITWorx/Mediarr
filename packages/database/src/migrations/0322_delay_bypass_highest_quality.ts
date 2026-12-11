import type { Kysely } from "kysely";

/**
 * Radarr/Sonarr "Bypass if Highest Quality": a release in the highest quality the item's profile
 * allows, on the preferred protocol, is not held by the delay. Off for every existing profile, so
 * nothing changes until an operator (or a reviewed donor migration) switches it on. Portable
 * SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("delay_profiles")
    .addColumn("bypass_if_highest_quality", "integer", (c) => c.notNull().defaultTo(0))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("delay_profiles").dropColumn("bypass_if_highest_quality").execute();
}
