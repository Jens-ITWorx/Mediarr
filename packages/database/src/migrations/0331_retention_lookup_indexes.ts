import type { Kysely } from "kysely";

/**
 * Indexes for two retention steps (audit 2026-12-24), additive only:
 * - `migration_reports` had none, while the source sync, readiness and the report retention all
 *   look up the newest report per source app, location and mode;
 * - the Soulseek snapshot retention keeps any snapshot a transfer names (`soulseek_transfers
 *   .snapshot_id`), which is otherwise a full scan of the transfers per candidate row.
 * Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createIndex("migration_reports_source_mode_idx")
    .on("migration_reports")
    .columns(["source_app", "source_location", "mode", "created_at"])
    .execute();
  await db.schema
    .createIndex("soulseek_transfers_snapshot_idx")
    .on("soulseek_transfers")
    .column("snapshot_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("soulseek_transfers_snapshot_idx").execute();
  await db.schema.dropIndex("migration_reports_source_mode_idx").execute();
}
