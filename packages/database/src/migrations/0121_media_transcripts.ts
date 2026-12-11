import type { Kysely } from "kysely";

/**
 * Speech-to-text transcripts (master TODO 297/187): one WebVTT transcript per media item, produced
 * by the owner's configured Whisper-compatible service. Kept in the database, so no file is written
 * beside library media; the provenance (service, model, source file) is recorded with it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("media_transcripts")
    .addColumn("resource_ref", "text", (c) => c.primaryKey().notNull())
    .addColumn("file_asset_id", "text", (c) => c.notNull())
    .addColumn("format", "text", (c) => c.notNull())
    .addColumn("content", "text", (c) => c.notNull())
    .addColumn("service", "text", (c) => c.notNull())
    .addColumn("model", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("media_transcripts").ifExists().execute();
}
