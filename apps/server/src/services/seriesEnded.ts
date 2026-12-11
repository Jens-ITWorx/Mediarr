import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { seriesCompletePredicate } from "./seriesDesiredState.js";

/**
 * FE017 — an ended series: the stored series status says so, or the metadata provider reported it
 * ended or cancelled (TMDB "Ended"/"Canceled", TVDB "Ended"). Metadata values are JSON-encoded.
 */
export const seriesEndedPredicate = sql<boolean>`(series.status = 'ended' or exists (
  select 1 from metadata_fields sem
  where sem.identity_id = series.identity_id
    and sem.field = 'status'
    and lower(sem.value) in ('"ended"', '"canceled"', '"cancelled"')
))`;

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a finished (ended and complete) series waits between metadata refreshes. */
export const FINISHED_REFRESH_INTERVAL_MS = 7 * DAY_MS;

/**
 * The TMDB-linked series due for the daily episode sync. A finished series (ended, with every
 * aired desired episode in place) is quiet: it is refreshed weekly instead of daily, which still
 * catches a revival or a late special without spending provider traffic every day (FE017).
 */
export async function seriesRefreshDue(db: Db, now = new Date(), limit = 50) {
  const cutoff = new Date(now.getTime() - DAY_MS).toISOString();
  const finishedCutoff = new Date(now.getTime() - FINISHED_REFRESH_INTERVAL_MS).toISOString();
  const complete = await seriesCompletePredicate(db, now);
  const syncJob = (since: string) => sql<boolean>`exists (
    select 1 from jobs srj
    where srj.type = 'series.sync-episodes'
      and srj.resource_ref = 'series:' || series.identity_id
      and (srj.queued_at >= ${since} or srj.status in ('queued', 'running'))
  )`;
  return db
    .selectFrom("series")
    .innerJoin("external_aliases", "external_aliases.identity_id", "series.identity_id")
    .select(["series.identity_id", "external_aliases.value"])
    .where("external_aliases.provider", "=", "tmdb")
    .where("external_aliases.namespace", "=", "series")
    .where(sql<boolean>`not ${syncJob(cutoff)}`)
    .where(
      sql<boolean>`(not (${seriesEndedPredicate} and ${complete}) or not ${syncJob(finishedCutoff)})`
    )
    .orderBy("series.identity_id")
    .limit(limit)
    .execute();
}

/** The ended series among `ids`. */
export async function endedSeriesIds(db: Db, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let index = 0; index < ids.length; index += 500) {
    const rows = await db
      .selectFrom("series")
      .select("identity_id")
      .where("identity_id", "in", ids.slice(index, index + 500))
      .where(seriesEndedPredicate)
      .execute();
    for (const row of rows) out.add(row.identity_id);
  }
  return out;
}
