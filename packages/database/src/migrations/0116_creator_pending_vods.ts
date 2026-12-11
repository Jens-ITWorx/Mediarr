import type { Kysely } from "kysely";

/**
 * Livestream lifecycle (master TODO 346/347): an upcoming or live creator stream is not downloaded
 * mid-stream. It waits here with the representation its source chose, and the live sweep acquires
 * the final VOD once the provider reports the stream has ended.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("creator_pending_vods")
    .addColumn("media_identity_id", "text", (c) => c.primaryKey().notNull())
    .addColumn("representation", "text", (c) => c.notNull())
    .addColumn("source_id", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("last_checked_at", "text")
    .addColumn("checks", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("gave_up_at", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("creator_pending_vods").ifExists().execute();
}
