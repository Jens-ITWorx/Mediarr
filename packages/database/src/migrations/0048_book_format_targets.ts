import type { Kysely } from "kysely";

/**
 * Per-format Books monitoring (§3).
 *
 * A book is not "present or absent" — a Work can want an EPUB *and* a PDF, and those states are
 * independent. Collapsing them into one "book exists" flag is exactly the modelling mistake that
 * makes a library silently stop hunting the format the operator actually reads. So the wanted state
 * is keyed on (work, edition?, format): EPUB can be fulfilled while PDF is still missing.
 *
 * `edition_id` NULL means "any edition of this work satisfies this format" — the common case. A
 * non-null edition pins the target to one specific edition (an illustrated anniversary edition is a
 * different edition, not a different copy of the same one).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("book_format_targets")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("work_identity_id", "text", (c) =>
      c.notNull().references("works.identity_id").onDelete("cascade")
    )
    /** null = any edition of the work satisfies this format */
    .addColumn("edition_id", "text")
    .addColumn("format", "text", (c) => c.notNull())
    /** required | optional — an optional format never blocks "the work is satisfied" */
    .addColumn("requirement", "text", (c) => c.notNull().defaultTo("required"))
    .addColumn("monitored", "integer", (c) => c.notNull().defaultTo(1))
    /** wanted | fulfilled — derived from edition_format_assets, cached for cheap wanted queries */
    .addColumn("state", "text", (c) => c.notNull().defaultTo("wanted"))
    .addColumn("fulfilled_asset_id", "text")
    .addColumn("last_evaluated_at", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // one target per (work, edition, format) — a second row for the same triple is a duplicate intent
  await db.schema
    .createIndex("book_format_targets_unique")
    .on("book_format_targets")
    .columns(["work_identity_id", "edition_id", "format"])
    .unique()
    .execute();
  await db.schema
    .createIndex("book_format_targets_wanted")
    .on("book_format_targets")
    .columns(["state", "monitored"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("book_format_targets").execute();
}
