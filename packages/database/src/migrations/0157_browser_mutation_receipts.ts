import type { Kysely } from "kysely";

/** Durable request claims: a crash never makes an issued browser mutation safe to repeat. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("browser_mutation_receipts")
    .addColumn("actor_id", "text", (column) => column.notNull())
    .addColumn("request_key", "text", (column) => column.notNull())
    .addColumn("scope_hash", "text", (column) => column.notNull())
    .addColumn("request_hash", "text", (column) => column.notNull())
    .addColumn("state", "text", (column) => column.notNull())
    .addColumn("status_code", "integer")
    .addColumn("response_json", "text")
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("completed_at", "text")
    .addPrimaryKeyConstraint("browser_mutation_receipts_pk", ["actor_id", "request_key"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("browser_mutation_receipts").execute();
}
