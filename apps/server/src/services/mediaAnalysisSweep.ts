import { nowIso, type Db } from "@mediarr/database";

/** app_settings key holding the last file asset id the analysis sweep inspected. */
export const MEDIA_ANALYZE_CURSOR_KEY = "media.analyzeCursor";

const BASE_BACKOFF_MS = 60 * 60_000; // 1 h after the first failure
const MAX_BACKOFF_MS = 7 * 24 * 60 * 60_000; // never more than a week between retries

/** Backoff after `attempts` consecutive failures: 1 h, 2 h, 4 h … capped at 7 days. */
export function mediaAnalysisBackoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
}

/**
 * A14 — next bounded batch of unanalysed, present files: ordered by id after the persisted
 * cursor (wrapping once at the end), skipping files whose last failure is still in backoff. The
 * cursor advances past every file returned, so unreadable files can no longer pin the sweep.
 */
export async function nextMediaAnalysisBatch(
  db: Db,
  limit: number,
  now = nowIso()
): Promise<{ id: string; path: string }[]> {
  const cursor = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", MEDIA_ANALYZE_CURSOR_KEY)
    .executeTakeFirst();
  const load = (afterId: string | null) => {
    let query = db
      .selectFrom("file_assets")
      .select(["file_assets.id", "file_assets.path"])
      .where("file_assets.media_info", "is", null)
      .where("file_assets.missing_since", "is", null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("media_analysis_failures as failure")
              .select("failure.file_asset_id")
              .whereRef("failure.file_asset_id", "=", "file_assets.id")
              .where("failure.next_attempt_at", ">", now)
          )
        )
      );
    if (afterId) query = query.where("file_assets.id", ">", afterId);
    return query.orderBy("file_assets.id", "asc").limit(limit).execute();
  };
  let batch = await load(cursor?.value || null);
  if (batch.length === 0 && cursor?.value) batch = await load(null);
  // Fewer than a full batch means the walk reached the end: restart from the top next time.
  const next = batch.length === limit ? batch.at(-1)!.id : "";
  if ((cursor?.value ?? "") !== next) {
    const updatedAt = nowIso();
    if (cursor)
      await db
        .updateTable("app_settings")
        .set({ value: next, updated_at: updatedAt })
        .where("key", "=", MEDIA_ANALYZE_CURSOR_KEY)
        .execute();
    else
      await db
        .insertInto("app_settings")
        .values({ key: MEDIA_ANALYZE_CURSOR_KEY, value: next, updated_at: updatedAt })
        .execute();
  }
  return batch;
}

/** Record one failed analysis: attempts + 1 and the next allowed attempt (A14). */
export async function recordMediaAnalysisFailure(
  db: Db,
  fileAssetId: string,
  error: unknown
): Promise<void> {
  const failedAt = nowIso();
  // ffprobe/stat messages may carry a library path but never credentials; keep them short.
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
  await db.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom("media_analysis_failures")
      .select("attempts")
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    const attempts = (current?.attempts ?? 0) + 1;
    const nextAttemptAt = new Date(
      new Date(failedAt).getTime() + mediaAnalysisBackoffMs(attempts)
    ).toISOString();
    if (current)
      await trx
        .updateTable("media_analysis_failures")
        .set({ attempts, failed_at: failedAt, next_attempt_at: nextAttemptAt, last_error: message })
        .where("file_asset_id", "=", fileAssetId)
        .execute();
    else
      await trx
        .insertInto("media_analysis_failures")
        .values({
          file_asset_id: fileAssetId,
          attempts,
          failed_at: failedAt,
          next_attempt_at: nextAttemptAt,
          last_error: message,
        })
        .execute();
  });
}
