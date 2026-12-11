import type { Kysely } from "kysely";

/** Editions are not media identities; their manual evidence must not leak to sibling Works. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("book_edition_metadata_fields")
    .addColumn("edition_id", "text", (c) =>
      c.notNull().references("book_editions.id").onDelete("cascade")
    )
    .addColumn("field", "text", (c) => c.notNull())
    .addColumn("value_json", "text", (c) => c.notNull())
    .addColumn("source_provider", "text", (c) => c.notNull())
    .addColumn("locked", "integer", (c) => c.notNull())
    .addColumn("locked_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("book_edition_metadata_fields_pk", ["edition_id", "field"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("book_edition_metadata_fields").execute();
}
