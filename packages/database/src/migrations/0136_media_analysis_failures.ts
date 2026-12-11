import { type Kysely } from "kysely";

/**
 * Hardening wave 2 (audit A14) — failed media analysis bookkeeping.
 *
 * The `media.analyze` sweep picks file assets without `media_info`. A file ffprobe cannot read
 * stayed unanalysed and was picked again by every sweep, so ten unreadable files wedged it. Each
 * failure now records an attempt count and a backoff deadline here; the sweep skips a file until
 * its `next_attempt_at` and walks the remaining files by id with a cursor.
 *
 * The row is removed on a later successful analysis and with its file asset (ON DELETE CASCADE).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("media_analysis_failures")
    .ifNotExists()
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("attempts", "integer", (c) => c.notNull())
    .addColumn("failed_at", "text", (c) => c.notNull())
    .addColumn("next_attempt_at", "text", (c) => c.notNull())
    .addColumn("last_error", "text")
    .execute();
  await db.schema
    .createIndex("media_analysis_failures_next_idx")
    .ifNotExists()
    .on("media_analysis_failures")
    .columns(["next_attempt_at"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("media_analysis_failures_next_idx").ifExists().execute();
  await db.schema.dropTable("media_analysis_failures").ifExists().execute();
}
