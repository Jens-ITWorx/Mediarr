import path from "node:path";
import { sql, type Db } from "@mediarr/database";

/**
 * Every column that references a file asset. A present file record referenced by none of them is
 * a stale database record (master TODO 337): Mediarr tracks the file but no library item, import,
 * rename, derivation or subtitle uses it. The guard test fails when a table gains a file reference
 * that is not listed here, so a new reference can never turn real files into false findings.
 */
export const FILE_ASSET_REFERENCES = [
  ["movie_edition_files", "file_asset_id"],
  ["movie_representation_files", "file_asset_id"],
  ["episode_file_mappings", "file_asset_id"],
  ["episode_representation_files", "file_asset_id"],
  ["track_file_mappings", "file_asset_id"],
  ["edition_format_assets", "file_asset_id"],
  ["audiobook_parts", "file_asset_id"],
  ["comic_issues", "file_asset_id"],
  ["manga_chapters", "file_asset_id"],
  ["game_editions", "file_asset_id"],
  ["videos", "file_asset_id"],
  ["course_lessons", "file_asset_id"],
  ["adult_scenes", "file_asset_id"],
  ["podcast_episodes", "file_asset_id"],
  ["periodical_issues", "file_asset_id"],
  ["creator_media", "file_asset_id"],
  ["subtitle_artifacts", "media_file_asset_id"],
  ["media_transcripts", "file_asset_id"],
  ["tdarr_derivations", "source_file_asset_id"],
  ["tdarr_derivations", "imported_file_asset_id"],
  ["file_language_overrides", "file_asset_id"],
  ["book_import_fulfillments", "file_asset_id"],
  ["music_import_fulfillments", "file_asset_id"],
  ["rename_operations", "file_asset_id"],
  ["rename_operations", "active_file_asset_id"],
  ["staged_derivations", "source_file_asset_id"],
  ["staged_derivations", "active_source_file_asset_id"],
  ["staged_derivations", "derived_file_asset_id"],
  ["movie_file_assignments", "file_asset_id"],
  ["series_file_assignments", "file_asset_id"],
  ["music_file_assignments", "file_asset_id"],
  ["music_representation_files", "file_asset_id"],
  ["file_quality_overrides", "file_asset_id"],
  ["file_custom_format_overrides", "file_asset_id"],
  ["file_release_group_overrides", "file_asset_id"],
  // watched-state evidence; a complete read drops it once no movie or episode uses the file
  ["media_server_play_states", "file_asset_id"],
  // ledger #279 release grants: a file named by a grant (active or audit) is never a false finding
  ["music_representation_release_files", "file_asset_id"],
] as const;

/**
 * References whose column name does not end in `file_asset_id` (the guard test cannot find them),
 * each with an optional filter: active ownership claims name the file asset in `owner_ref`.
 */
export const OTHER_FILE_ASSET_REFERENCES = [
  ["book_format_targets", "fulfilled_asset_id", null],
  ["ownership_claims", "owner_ref", "active"],
] as const;

/**
 * Columns that name a file asset only as BOOKKEEPING, never as a use of the file. They are not
 * references for the stale check (a file only they mention is still stale) and every one of them
 * is ON DELETE CASCADE, so removing a stale record also removes its bookkeeping rows.
 * - media_analysis_failures (A14): ffprobe failure/backoff record of the media.analyze sweep.
 */
export const BOOKKEEPING_FILE_ASSET_COLUMNS = [
  ["media_analysis_failures", "file_asset_id"],
  // OM092: cached dump hashes of a game file; a result cache, never file use, cascades with the record
  ["game_dump_checks", "file_asset_id"],
  // Source-bound diagnostic caches/mappings, not ownership or retention authority. Each cascades
  // with the asset (music observations transitively through their composite binding FK).
  ["comic_issue_creator_observations", "file_asset_id"],
  ["reader_item_bindings", "file_asset_id"],
  ["music_play_count_bindings", "file_asset_id"],
  ["music_play_count_observations", "file_asset_id"],
  // FE063 is append-only only for an asset's lifetime; the import journal remains separate.
  ["video_file_release_claims", "file_asset_id"],
  // Subtitle sweep order and the Wanted report's per-file rows; both cascade with the asset.
  ["subtitle_search_state", "file_asset_id"],
  ["subtitle_wanted", "file_asset_id"],
] as const;

/** Immutable historical receipts, never current file use and never cascaded away. */
export const HISTORICAL_FILE_ASSET_COLUMNS = [
  ["file_record_retirements", "file_asset_id"],
  ["integrity_podcast_repairs", "file_asset_id"],
  ["integrity_music_repairs", "file_asset_id"],
  ["integrity_audiobook_repairs", "file_asset_id"],
  // OM109 completion receipts deliberately have no asset FK and survive inventory retirement.
  ["periodical_archives", "file_asset_id"],
] as const;

/** Files newer than this are still being linked by an import and are never reported. */
export const STALE_GRACE_MS = 6 * 60 * 60 * 1000;

export interface StaleFileRecords {
  count: number;
  /** bounded sample of host paths; the report surface converts them to library-relative paths */
  sample: { id: string; path: string }[];
}

/**
 * Present file records referenced by no table (read-only, bounded sample). One anti-join against
 * the union of every reference: the union is materialized once, so no reference column needs its
 * own index and the sweep stays O(n log n) on SQLite and PostgreSQL alike.
 */
export async function findStaleFileRecords(
  db: Db,
  sampleLimit = 100,
  now = Date.now(),
  options: { excludeRoots?: readonly string[]; includeMissing?: boolean } = {}
): Promise<StaleFileRecords> {
  const referenced = sql.join(
    [
      ...FILE_ASSET_REFERENCES.map(
        ([table, column]) =>
          sql`select ${sql.ref(column)} as id from ${sql.table(table)} where ${sql.ref(column)} is not null`
      ),
      ...OTHER_FILE_ASSET_REFERENCES.map(([table, column, activeColumn]) =>
        activeColumn
          ? sql`select ${sql.ref(column)} as id from ${sql.table(table)} where ${sql.ref(activeColumn)} = 1`
          : sql`select ${sql.ref(column)} as id from ${sql.table(table)} where ${sql.ref(column)} is not null`
      ),
    ],
    sql` union `
  );
  const cutoff = new Date(now - STALE_GRACE_MS).toISOString();
  // Records under an excluded root (the private adult root) are neither counted nor sampled.
  const excluded = (options.excludeRoots ?? []).map((root) => {
    const resolved = path.resolve(root);
    const prefix = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
    // `!` as the LIKE escape keeps Windows backslashes literal on SQLite and PostgreSQL alike.
    const pattern = `${prefix.replace(/[!%_]/g, (char) => `!${char}`)}%`;
    return sql`(f.path = ${resolved} or f.path like ${pattern} escape '!')`;
  });
  const notExcluded = excluded.length ? sql`and not (${sql.join(excluded, sql` or `)})` : sql``;
  const rows = await sql<{ id: string; path: string; total: number | string }>`
    select f.id, f.path, count(*) over () as total
    from file_assets as f
    left join (${referenced}) as ref on ref.id = f.id
    where ${options.includeMissing ? sql`1 = 1` : sql`f.missing_since is null`} and f.created_at < ${cutoff} and ref.id is null ${notExcluded}
    order by f.path
    limit ${sampleLimit}
  `.execute(db);
  return {
    count: Number(rows.rows[0]?.total ?? 0),
    sample: rows.rows.map((row) => ({ id: row.id, path: row.path })),
  };
}
