import type { Kysely } from "kysely";

/**
 * Operator audio-language corrections for imported Movie/Series files (master TODO 142). Media
 * Truth's stream tags stay untouched; consumers that decide by audio language (subtitle Wanted)
 * read the effective languages through this audited override while it still describes the file
 * (the analysed languages it corrected are kept, so a re-analysis makes it stale).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("file_language_overrides")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().notNull().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("audio_languages", "text", (c) => c.notNull())
    .addColumn("analysed_languages", "text", (c) => c.notNull())
    // size:mtime of the file the correction was made for; a replaced file never inherits it
    .addColumn("file_fingerprint", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("set_by", "text")
    .addColumn("set_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("file_language_overrides").ifExists().execute();
}
