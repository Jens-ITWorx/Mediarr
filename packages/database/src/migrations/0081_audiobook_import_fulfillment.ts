import type { Kysely } from "kysely";

/** Physical import and domain fulfillment are separate durable phases. No legacy intent is guessed. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("audiobook_import_fulfillments")
    .addColumn("plan_id", "text", (c) =>
      c.primaryKey().references("import_plans.id").onDelete("restrict")
    )
    .addColumn("edition_identity_id", "text", (c) => c.notNull())
    .addColumn("payload", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("representation_id", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("completed_at", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("audiobook_import_fulfillments").execute();
}
