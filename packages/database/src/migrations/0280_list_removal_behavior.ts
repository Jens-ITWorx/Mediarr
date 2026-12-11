import type { Kysely } from "kysely";

/**
 * ST063: what happens when a title leaves an import list. Each list chooses `nothing` (default,
 * the previous behaviour), `unmonitor` or `review`; there is deliberately no delete option. The
 * snapshot row remembers which choice was applied to a removed title and when, so a re-sync never
 * applies it twice and the list page can show it. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("list_sources")
    .addColumn("on_removal", "text", (c) => c.notNull().defaultTo("nothing"))
    .execute();
  await db.schema.alterTable("list_items").addColumn("removal_outcome", "text").execute();
  await db.schema.alterTable("list_items").addColumn("removal_applied_at", "text").execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("list_items").dropColumn("removal_applied_at").execute();
  await db.schema.alterTable("list_items").dropColumn("removal_outcome").execute();
  await db.schema.alterTable("list_sources").dropColumn("on_removal").execute();
}
