import { sql, type Kysely } from "kysely";

/**
 * Movie/Series parity wave (ledger #269, docs/execution/MOVIE_SERIES_PARITY_GAPS.md).
 *
 * 1. `movies.minimum_availability` — the per-movie gate deciding when a monitored movie becomes
 *    wanted and automatically searched. Owner decision 2026-10-28 (DECISION_LOG "Minimum
 *    availability for existing movies"): every row that exists when this migration runs is set to
 *    `legacy_status`, which keeps exactly the previous behaviour (Wanted: status rule; Hunts and
 *    RSS: not gated). The column default `released` applies only to movies inserted afterwards,
 *    which therefore use the Radarr rule (release dates decide; theatrical + 90 days fallback).
 * 2. `release_blocklist` — the operator surface over the failed-grab blocklist. Failed grabs stay the
 *    implicit source of truth and are never rewritten; this table only records
 *    - `source = 'manual'`: an operator-added block (active while `removed_at` is null), and
 *    - `source = 'failed_grab'`: an operator clearance of one failed grab (`grab_id`); clearing an
 *      entry writes one such row for every failed grab of that title, so a later failure of the
 *      same release title (a new grab id) blocks again.
 *    A partial unique index keeps at most one active manual entry per (resource_ref, release_title).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("movies")
    .addColumn("minimum_availability", "text", (c) => c.notNull().defaultTo("released"))
    .execute();
  await sql`update movies set minimum_availability = 'legacy_status'`.execute(db);

  await db.schema
    .createTable("release_blocklist")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("source", "text", (c) => c.notNull())
    .addColumn("resource_ref", "text", (c) => c.notNull())
    .addColumn("release_title", "text", (c) => c.notNull())
    .addColumn("grab_id", "text")
    .addColumn("reason", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .addColumn("removed_at", "text")
    .addColumn("removed_by", "text")
    .execute();
  await db.schema
    .createIndex("release_blocklist_resource_idx")
    .on("release_blocklist")
    .columns(["resource_ref", "removed_at"])
    .execute();
  await sql`create unique index release_blocklist_manual_active_uq on release_blocklist (resource_ref, release_title) where source = 'manual' and removed_at is null`.execute(
    db
  );
  await db.schema
    .createIndex("release_blocklist_grab_idx")
    .on("release_blocklist")
    .column("grab_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("release_blocklist").ifExists().execute();
  await db.schema.alterTable("movies").dropColumn("minimum_availability").execute();
}
