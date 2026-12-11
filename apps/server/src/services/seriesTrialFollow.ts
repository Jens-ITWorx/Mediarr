import { nowIso, type Db } from "@mediarr/database";
import type { StoredSeriesMonitorMode } from "@mediarr/contracts";
import { applyMonitoringReapply, reviewMonitoringReapply } from "./seriesMonitoringReapply.js";
import { playedEpisodeIds } from "./watchState.js";

/**
 * FE007 — "try season 1, then follow". A series on trial follows only its first regular season;
 * once an enabled media server reports enough of that season watched (`watched_threshold`
 * episodes, or the whole season when it is shorter), the scheduled `series.trial-follow` job widens
 * monitoring to "all" through the same reviewed reapply the operator uses. The job is classified
 * DB_MUTATE, so Observe/deny-all suppresses it like every other library mutation. Files are never
 * touched and no evidence means "not yet", never "watched".
 */
export const DEFAULT_TRIAL_THRESHOLD = 3;

export interface TrialProgress {
  /** the first regular season, or null when the series has no regular episodes yet */
  season: number | null;
  /** episodes of that season with a present file a media server reported played */
  watched: number;
  /** regular episodes of that season known to Mediarr */
  episodes: number;
}

/** Whether a trial has met its condition: the threshold, or every episode of a shorter season. */
export function trialMet(progress: TrialProgress, threshold: number): boolean {
  if (progress.season === null || progress.watched === 0) return false;
  return progress.watched >= Math.min(Math.max(1, threshold), Math.max(1, progress.episodes));
}

export async function trialProgress(db: Db, seriesId: string): Promise<TrialProgress> {
  const first = await db
    .selectFrom("episodes")
    .select((eb) => eb.fn.min("season_number").as("season"))
    .where("series_identity_id", "=", seriesId)
    .where("season_number", ">", 0)
    .executeTakeFirst();
  const season = first?.season === null || first?.season === undefined ? null : Number(first.season);
  if (season === null) return { season: null, watched: 0, episodes: 0 };
  const episodes = await db
    .selectFrom("episodes")
    .select("identity_id")
    .where("series_identity_id", "=", seriesId)
    .where("season_number", "=", season)
    .execute();
  const played = await playedEpisodeIds(
    db,
    episodes.map((row) => row.identity_id)
  );
  return { season, watched: played.size, episodes: episodes.length };
}

/** Review and apply one monitoring mode in a single step (the review is taken just before). */
export async function applySeriesMonitorMode(
  db: Db,
  seriesId: string,
  mode: StoredSeriesMonitorMode,
  authorize: (db: Db) => Promise<void>
) {
  const review = await reviewMonitoringReapply(db, seriesId, mode);
  return applyMonitoringReapply(
    db,
    seriesId,
    {
      version: 1,
      mode,
      specials: "keep",
      expectedRevision: review.revision,
      reviewToken: review.reviewToken,
    },
    authorize
  );
}

export interface TrialFollowDeps {
  authorize: (db: Db) => Promise<void>;
  appendEvent: (
    type: string,
    options: { resourceRef: string; payload: Record<string, unknown> }
  ) => Promise<unknown>;
}

/** One bounded pass over trial series; each series is its own reviewed apply. */
export async function runSeriesTrialFollow(db: Db, deps: TrialFollowDeps, limit = 200) {
  const rows = await db
    .selectFrom("series_trial_follows")
    .selectAll()
    .where("state", "=", "trial")
    .orderBy("last_checked_at")
    .orderBy("series_identity_id")
    .limit(limit)
    .execute();
  let followed = 0;
  let failed = 0;
  for (const row of rows) {
    const progress = await trialProgress(db, row.series_identity_id);
    const checkedAt = nowIso();
    if (!trialMet(progress, Number(row.watched_threshold))) {
      await db
        .updateTable("series_trial_follows")
        .set({ last_checked_at: checkedAt })
        .where("series_identity_id", "=", row.series_identity_id)
        .execute();
      continue;
    }
    try {
      const result = await applySeriesMonitorMode(db, row.series_identity_id, "all", deps.authorize);
      await db
        .updateTable("series_trial_follows")
        .set({ state: "followed", followed_at: checkedAt, last_checked_at: checkedAt, last_error: null })
        .where("series_identity_id", "=", row.series_identity_id)
        .where("state", "=", "trial")
        .execute();
      await deps.appendEvent("series.trial-followed", {
        resourceRef: `series:${row.series_identity_id}`,
        payload: {
          season: progress.season,
          watched: progress.watched,
          threshold: Number(row.watched_threshold),
          monitored: result.monitored,
        },
      });
      followed += 1;
    } catch (error) {
      failed += 1;
      await db
        .updateTable("series_trial_follows")
        .set({
          last_checked_at: checkedAt,
          last_error: error instanceof Error ? error.message.slice(0, 500) : "apply failed",
        })
        .where("series_identity_id", "=", row.series_identity_id)
        .execute();
    }
  }
  return { inspected: rows.length, followed, failed };
}
