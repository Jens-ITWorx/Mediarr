import type { Kysely } from "kysely";

/**
 * Improvement sweep 2026-11 (reports 05-1, 05-5, 05-13): lookups that filter or order on columns
 * no index covered.
 * - Every title page, path lookup, deletion plan and library ingest finds ownership claims by
 *   owner; the only key started with the physical file, so each lookup read every claim.
 * - Home's stuck-task card reads the newest finished runs per job type.
 * - Calendar, Home and the calendar feed read comics, podcast episodes and audiobooks by date.
 * Index only; no data is rewritten. Portable SQLite / PostgreSQL.
 */
const INDEXES: { name: string; table: string; columns: string[] }[] = [
  { name: "ownership_claims_owner_idx", table: "ownership_claims", columns: ["owner_kind", "owner_ref", "active"] },
  { name: "jobs_type_status_finished_idx", table: "jobs", columns: ["type", "status", "finished_at"] },
  { name: "comic_issues_store_date_idx", table: "comic_issues", columns: ["store_date"] },
  { name: "podcast_episodes_published_at_idx", table: "podcast_episodes", columns: ["published_at"] },
  { name: "audiobook_editions_publication_date_idx", table: "audiobook_editions", columns: ["publication_date"] },
];

export async function up<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of INDEXES)
    await db.schema.createIndex(index.name).ifNotExists().on(index.table).columns(index.columns).execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of [...INDEXES].reverse()) await db.schema.dropIndex(index.name).ifExists().execute();
}
