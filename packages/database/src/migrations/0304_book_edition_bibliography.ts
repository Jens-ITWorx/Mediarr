import type { Kysely } from "kysely";

/** Edition facts do not belong to the work-wide metadata or canonical ISBN/manual-field authority. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.createTable("book_edition_bibliography")
    .addColumn("edition_id", "text", c => c.primaryKey().references("book_editions.id").onDelete("cascade"))
    .addColumn("binding_hash", "text", c => c.notNull())
    .addColumn("provider_value", "text")
    .addColumn("manual_credits", "text")
    .addColumn("fetched_at", "text")
    .addColumn("updated_at", "text", c => c.notNull()).execute();
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("book_edition_bibliography").ifExists().execute();
}
