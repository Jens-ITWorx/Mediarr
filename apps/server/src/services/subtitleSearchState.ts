import { nowIso, sql, type Db } from "@mediarr/database";
import { hideAdultFile } from "./adultScope.js";

/**
 * Subtitle search order and the Wanted report (audit 2026-12-24, finding 1).
 *
 * The sweep used to walk `file_assets.id` from a cursor. Those ids are random UUIDs, so a new
 * episode in a large library waited for the cursor to come round (weeks). The sweep now takes the
 * files that were never evaluated first (newest first, so fresh imports win), then the files
 * evaluated longest ago. Imports also queue a targeted search for their own files.
 */

/** Files one scheduled sweep evaluates. */
export const SUBTITLE_SWEEP_BATCH = 200;
/** Files one import-triggered search job evaluates at most. */
export const SUBTITLE_IMPORT_SEARCH_MAX_FILES = 50;
/** The import's own Media Truth analysis gets this head start before the targeted search. */
export const SUBTITLE_IMPORT_SEARCH_DELAY_MS = 60_000;
/** How long a targeted search waits for an imported file's media analysis before leaving it to the sweep. */
export const SUBTITLE_IMPORT_ANALYSIS_WAIT_MS = 30 * 60_000;
/** Recheck interval while waiting for that analysis. */
export const SUBTITLE_IMPORT_ANALYSIS_RETRY_MS = 2 * 60_000;
/** A file evaluated this recently (e.g. by a sweep) is not searched again by an import trigger. */
export const SUBTITLE_RECENT_EVALUATION_MS = 10 * 60_000;

export type SubtitleSearchTrigger = "sweep" | "import";

export interface SubtitleWantedRecord {
  requirement: { language: string; forced: string; hearingImpaired: string };
  reason: string;
  existingScore: number | null;
}

/** Never-evaluated files first (newest first), then the oldest evaluation; adult files never. */
export function selectSubtitleSweepBatch(db: Db, limit = SUBTITLE_SWEEP_BATCH) {
  return db
    .selectFrom("file_assets")
    .leftJoin("subtitle_search_state as state", "state.file_asset_id", "file_assets.id")
    .selectAll("file_assets")
    .where("file_assets.missing_since", "is", null)
    .where("file_assets.media_info", "is not", null)
    // adult files never reach third-party subtitle providers or the shared Wanted report
    .where(hideAdultFile("file_assets.id"))
    .orderBy(sql`case when state.last_searched_at is null then 0 else 1 end`, "asc")
    .orderBy(
      sql`case when state.last_searched_at is null then file_assets.created_at else null end`,
      "desc"
    )
    .orderBy("state.last_searched_at", "asc")
    .orderBy("file_assets.id", "asc")
    .limit(limit)
    .execute();
}

/**
 * Records one evaluation: the file's search time and exactly the requirements it still wants.
 * The wanted rows are replaced as a whole, so a satisfied requirement disappears from the report.
 * `wanted: null` records only the attempt (the inventory could not be read): the file moves to the
 * back of the sweep order, so a few unreadable files can never starve the rest of the library, and
 * its last known wanted rows stay as they were.
 */
export async function recordSubtitleEvaluation(
  db: Db,
  fileAssetId: string,
  trigger: SubtitleSearchTrigger,
  wanted: readonly SubtitleWantedRecord[] | null,
  at = nowIso()
): Promise<void> {
  const write = async (trx: Db) => {
    // the file may have been removed meanwhile; its bookkeeping must not resurrect it
    const present = await trx
      .selectFrom("file_assets")
      .select("id")
      .where("id", "=", fileAssetId)
      .executeTakeFirst();
    if (!present) return;
    await trx
      .insertInto("subtitle_search_state")
      .values({ file_asset_id: fileAssetId, last_searched_at: at, trigger, wanted_count: wanted?.length ?? 0 })
      .onConflict((oc) =>
        oc
          .column("file_asset_id")
          .doUpdateSet(
            wanted
              ? { last_searched_at: at, trigger, wanted_count: wanted.length }
              : { last_searched_at: at, trigger }
          )
      )
      .execute();
    if (!wanted) return;
    await trx.deleteFrom("subtitle_wanted").where("file_asset_id", "=", fileAssetId).execute();
    if (wanted.length === 0) return;
    await trx
      .insertInto("subtitle_wanted")
      .values(
        wanted.map((entry, position) => ({
          file_asset_id: fileAssetId,
          position,
          language: entry.requirement.language,
          forced: entry.requirement.forced,
          hearing_impaired: entry.requirement.hearingImpaired,
          reason: entry.reason.slice(0, 500),
          existing_score: entry.existingScore,
          recorded_at: at,
        }))
      )
      .execute();
  };
  if (db.isTransaction) await write(db);
  else await db.transaction().execute(write);
}

export interface SubtitleWantedReportRow {
  mediaFileAssetId: string;
  mediaPath: string;
  requirement: { language: string; forced: string; hearingImpaired: string };
  reason: string;
  existingScore: number | null;
  recordedAt: string;
}

/**
 * The Wanted report over the whole evaluated library: every present, non-adult file's still-wanted
 * subtitles, newest evaluation first, with the true total.
 */
export async function readSubtitleWanted(
  db: Db,
  options: { limit?: number; offset?: number; language?: string | undefined } = {}
): Promise<{ total: number; files: number; entries: SubtitleWantedReportRow[] }> {
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 50)), 500);
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  let base = db
    .selectFrom("subtitle_wanted as wanted")
    .innerJoin("file_assets", "file_assets.id", "wanted.file_asset_id")
    .where("file_assets.missing_since", "is", null)
    .where(hideAdultFile("file_assets.id"));
  if (options.language) base = base.where("wanted.language", "=", options.language.toLowerCase());
  const counted = await base
    .select([
      sql<number | string>`count(*)`.as("total"),
      sql<number | string>`count(distinct wanted.file_asset_id)`.as("files"),
    ])
    .executeTakeFirst();
  const rows = await base
    .select([
      "wanted.file_asset_id as fileAssetId",
      "file_assets.path as path",
      "wanted.language",
      "wanted.forced",
      "wanted.hearing_impaired as hearingImpaired",
      "wanted.reason",
      "wanted.existing_score as existingScore",
      "wanted.recorded_at as recordedAt",
    ])
    .orderBy("wanted.recorded_at", "desc")
    .orderBy("file_assets.path", "asc")
    .orderBy("wanted.position", "asc")
    .limit(limit)
    .offset(offset)
    .execute();
  return {
    total: Number(counted?.total ?? 0),
    files: Number(counted?.files ?? 0),
    entries: rows.map((row) => ({
      mediaFileAssetId: row.fileAssetId,
      mediaPath: row.path,
      requirement: {
        language: row.language,
        forced: row.forced,
        hearingImpaired: row.hearingImpaired,
      },
      reason: row.reason,
      existingScore: row.existingScore === null ? null : Number(row.existingScore),
      recordedAt: row.recordedAt,
    })),
  };
}

/**
 * The present, non-adult video files an import placed (by path or id). Only files bound to a movie
 * or an episode qualify: those are the media the subtitle profiles describe.
 */
export async function importedVideoFileAssetIds(
  db: Db,
  target: { paths?: readonly string[] | undefined; fileAssetIds?: readonly string[] | undefined }
): Promise<string[]> {
  const column = target.fileAssetIds ? "file_assets.id" : "file_assets.path";
  const values = [...new Set(target.fileAssetIds ?? target.paths ?? [])].filter(
    (value) => typeof value === "string" && value.length > 0
  );
  const ids: string[] = [];
  for (let offset = 0; offset < values.length; offset += 200) {
    const rows = await db
      .selectFrom("file_assets")
      .select("file_assets.id")
      .where(column, "in", values.slice(offset, offset + 200))
      .where("file_assets.missing_since", "is", null)
      .where(hideAdultFile("file_assets.id"))
      .where((eb) =>
        eb.or([
          eb.exists(eb.selectFrom("movie_edition_files as bound").select("bound.file_asset_id").whereRef("bound.file_asset_id", "=", "file_assets.id")),
          eb.exists(eb.selectFrom("movie_representation_files as bound").select("bound.file_asset_id").whereRef("bound.file_asset_id", "=", "file_assets.id")),
          eb.exists(eb.selectFrom("episode_file_mappings as bound").select("bound.file_asset_id").whereRef("bound.file_asset_id", "=", "file_assets.id")),
          eb.exists(eb.selectFrom("episode_representation_files as bound").select("bound.file_asset_id").whereRef("bound.file_asset_id", "=", "file_assets.id")),
        ])
      )
      .orderBy("file_assets.id")
      .execute();
    ids.push(...rows.map((row) => row.id));
  }
  return ids;
}
