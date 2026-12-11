import type { Kysely } from "kysely";

/**
 * ST045: an indexer can be switched off per media domain. The column lists the domains it is OFF
 * for (JSON string[]), so the empty default keeps every existing indexer searching everything and a
 * domain added later starts enabled. One additive statement works on both SQLite and PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("indexers")
    .addColumn("disabled_domains", "text", (column) => column.notNull().defaultTo("[]"))
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("indexers").dropColumn("disabled_domains").execute();
}
