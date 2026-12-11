import type { Kysely } from "kysely";

/**
 * AU-B4 (bug and performance audit 2026-11-11): lookups that SQLite could only answer with a full
 * table scan, checked with EXPLAIN QUERY PLAN against the repository's own schema.
 * - Activity lists and counts filter `events` by type and order by time (polled every 30–60 s).
 * - Calendar and Home read movie availability by `metadata_fields.field`, whose key starts with the
 *   identity id.
 * - Calendar, Home and Wanted read episodes by air date.
 * - Scans, renames, file pages and subtitles find the owner of one file through the four video
 *   file-mapping tables, whose keys start with the parent id (music already has this index).
 * Index only; no data is rewritten. Portable SQLite / PostgreSQL.
 */
const INDEXES: { name: string; table: string; columns: string[] }[] = [
  { name: "events_type_occurred_idx", table: "events", columns: ["type", "occurred_at"] },
  { name: "metadata_fields_field_idx", table: "metadata_fields", columns: ["field", "identity_id"] },
  { name: "episodes_air_date_idx", table: "episodes", columns: ["air_date"] },
  { name: "episode_file_mappings_file_idx", table: "episode_file_mappings", columns: ["file_asset_id"] },
  { name: "movie_edition_files_file_idx", table: "movie_edition_files", columns: ["file_asset_id"] },
  { name: "episode_representation_files_file_idx", table: "episode_representation_files", columns: ["file_asset_id"] },
  { name: "movie_representation_files_file_idx", table: "movie_representation_files", columns: ["file_asset_id"] },
];

export async function up<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of INDEXES)
    await db.schema.createIndex(index.name).ifNotExists().on(index.table).columns(index.columns).execute();
}

export async function down<DB>(db: Kysely<DB>): Promise<void> {
  for (const index of [...INDEXES].reverse()) await db.schema.dropIndex(index.name).ifExists().execute();
}
