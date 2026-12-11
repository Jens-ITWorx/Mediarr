import type { Kysely } from "kysely";

/**
 * Operator quality corrections for imported Movie/Series files (master TODO 142). The effective
 * quality stays in `file_assets.import_quality`, which upgrade decisions already use; this table
 * keeps the audited override and the original value so clearing it restores the import truth.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("file_quality_overrides")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().notNull().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("original_quality", "text")
    .addColumn("quality", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("set_by", "text")
    .addColumn("set_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("file_quality_overrides").ifExists().execute();
}
