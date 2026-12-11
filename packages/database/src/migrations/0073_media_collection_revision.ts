import type { Kysely } from "kysely";

/**
 * A collection's membership, configuration and reversible history form one aggregate. A durable
 * monotonic revision lets its repository reject a writer that read an older aggregate rather than
 * silently overwriting a later edit.
 */
export async function up<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema
    .alterTable("media_collections")
    .addColumn("revision", "integer", (column) => column.notNull().defaultTo(0))
    .execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  await db.schema.alterTable("media_collections").dropColumn("revision").execute();
}
