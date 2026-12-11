import type { Kysely } from "kysely";

/**
 * ST062: a list adds at most this many new titles per sync run; the rest stay unresolved in the
 * list snapshot and are added on later runs. Existing lists get the default of 25. Portable
 * SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("list_sources")
    .addColumn("max_additions_per_run", "integer", (c) => c.notNull().defaultTo(25))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("list_sources").dropColumn("max_additions_per_run").execute();
}
