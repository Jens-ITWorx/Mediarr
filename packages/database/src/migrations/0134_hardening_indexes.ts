import { sql, type Kysely } from "kysely";

/**
 * Hardening wave 1 (audit D8/A12/A13) — indexes for queries that scanned whole tables on every
 * poll/sweep/retention run. Index only; no data is rewritten. Every statement is portable SQLite /
 * PostgreSQL (both support partial indexes with a WHERE clause).
 *
 * - jobs(queued_at): job list / activity ordering (`order by queued_at desc limit n`).
 * - jobs(status, finished_at): retention's terminal-job prune and finished-job history reads.
 * - jobs(type, resource_ref, queued_at): per-resource "latest job of type X" lookups, incl. the
 *   correlated NOT EXISTS in `series.refresh-sweep`.
 * - grabs(status), grabs(resource_ref, status): poller/active-grab scans, the release blocklist
 *   and the completed-grab import reconciler.
 * - grabs(grabbed_at), grabs(release_title): activity/history ordering and release dedupe.
 * - search_attempts(started_at), decision_snapshots(decided_at): retention windows.
 * - resource_leases(expires_at) WHERE released_at IS NULL: the governor reads only live leases
 *   (~20×/s); released history no longer pads the scan.
 * - music_add_requests(current_job_id): retention keeps jobs a Music Add request references.
 */
const INDEXES: { name: string; table: string; columns: string[] }[] = [
  { name: "jobs_queued_at_idx", table: "jobs", columns: ["queued_at"] },
  { name: "jobs_status_finished_at_idx", table: "jobs", columns: ["status", "finished_at"] },
  {
    name: "jobs_type_resource_queued_idx",
    table: "jobs",
    columns: ["type", "resource_ref", "queued_at"],
  },
  { name: "grabs_status_idx", table: "grabs", columns: ["status"] },
  { name: "grabs_resource_status_idx", table: "grabs", columns: ["resource_ref", "status"] },
  { name: "grabs_grabbed_at_idx", table: "grabs", columns: ["grabbed_at"] },
  { name: "grabs_release_title_idx", table: "grabs", columns: ["release_title"] },
  { name: "search_attempts_started_at_idx", table: "search_attempts", columns: ["started_at"] },
  {
    name: "decision_snapshots_decided_at_idx",
    table: "decision_snapshots",
    columns: ["decided_at"],
  },
  {
    name: "music_add_requests_current_job_idx",
    table: "music_add_requests",
    columns: ["current_job_id"],
  },
];

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const index of INDEXES)
    await db.schema
      .createIndex(index.name)
      .ifNotExists()
      .on(index.table)
      .columns(index.columns)
      .execute();
  await db.schema
    .createIndex("resource_leases_live_expires_idx")
    .ifNotExists()
    .on("resource_leases")
    .column("expires_at")
    .where(sql<boolean>`released_at is null`)
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex("resource_leases_live_expires_idx").ifExists().execute();
  for (const index of [...INDEXES].reverse())
    await db.schema.dropIndex(index.name).ifExists().execute();
}
