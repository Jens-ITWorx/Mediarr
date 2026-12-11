import type { Kysely } from "kysely";

/**
 * SN089: mute one title from a notification ("no more notifications about this title" or "quiet
 * for 30 days"). One row per resource ref; `muted_until` null means until the operator lifts it.
 * The notification router rejects every rule for a muted ref, with the mute as its stated reason.
 * `privacy_scope` is copied from the incident the mute was made from, so an adult mute is listed
 * only inside the adult privacy scope. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("notification_title_mutes")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("resource_ref", "text", (column) => column.notNull().unique())
    .addColumn("title", "text", (column) => column.notNull())
    .addColumn("muted_until", "text")
    .addColumn("privacy_scope", "text")
    .addColumn("created_at", "text", (column) => column.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("notification_title_mutes").execute();
}
