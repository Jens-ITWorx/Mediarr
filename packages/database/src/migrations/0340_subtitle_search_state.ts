import type { Kysely } from "kysely";

/**
 * Subtitle search bookkeeping per file (audit 2026-12-24, finding 1).
 *
 * `subtitle_search_state` records when the subtitle sweep or an import-triggered search last
 * evaluated a file. The sweep picks never-searched files first (newest first, so fresh imports
 * win) and then the files searched longest ago, instead of walking random UUID order.
 *
 * `subtitle_wanted` keeps the subtitles each evaluated file still wants (one row per wanted
 * requirement, replaced on every evaluation), so the Wanted report is a query over the whole
 * library instead of a sample of the last batch.
 *
 * Both are bookkeeping only and cascade with their file asset. Additive; portable SQLite /
 * PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("subtitle_search_state")
    .addColumn("file_asset_id", "text", (c) =>
      c.primaryKey().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("last_searched_at", "text", (c) => c.notNull())
    .addColumn("trigger", "text", (c) => c.notNull())
    .addColumn("wanted_count", "integer", (c) => c.notNull().defaultTo(0))
    .execute();
  await db.schema
    .createIndex("subtitle_search_state_searched_idx")
    .on("subtitle_search_state")
    .columns(["last_searched_at"])
    .execute();
  await db.schema
    .createTable("subtitle_wanted")
    .addColumn("file_asset_id", "text", (c) =>
      c.notNull().references("file_assets.id").onDelete("cascade")
    )
    .addColumn("position", "integer", (c) => c.notNull())
    .addColumn("language", "text", (c) => c.notNull())
    .addColumn("forced", "text", (c) => c.notNull())
    .addColumn("hearing_impaired", "text", (c) => c.notNull())
    .addColumn("reason", "text", (c) => c.notNull())
    .addColumn("existing_score", "integer")
    .addColumn("recorded_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("subtitle_wanted_pk", ["file_asset_id", "position"])
    .execute();
  await db.schema
    .createIndex("subtitle_wanted_language_idx")
    .on("subtitle_wanted")
    .columns(["language"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("subtitle_wanted").ifExists().execute();
  await db.schema.dropTable("subtitle_search_state").ifExists().execute();
}
