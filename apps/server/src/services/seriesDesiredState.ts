import { sql, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  seriesSlotFallbackSql,
  seriesSlotSeasonGateSql,
} from "@mediarr/domain";

/** A Series is missing when at least one aired, monitored episode lacks an active desired slot. */
export async function seriesMissingPredicate(db: Db, now = new Date()) {
  const missing = await missingEpisodePredicate(db);
  return sql<boolean>`exists (
    select 1 from episodes desired
    where desired.series_identity_id = series.identity_id
      and ${eligibleEpisodePredicate(now)} and ${missing}
  )`;
}

/** AU-A02: some current desired episode exists (the first half of the Available predicate). */
export function seriesHasDesiredPredicate(now = new Date()) {
  return sql<boolean>`exists (select 1 from episodes desired where desired.series_identity_id = series.identity_id
    and ${eligibleEpisodePredicate(now)})`;
}

/** Available means some current desired episode exists and none has a missing slot. */
export async function seriesCompletePredicate(db: Db, now = new Date()) {
  const missing = await seriesMissingPredicate(db, now);
  return sql<boolean>`exists (select 1 from episodes desired where desired.series_identity_id = series.identity_id
    and ${eligibleEpisodePredicate(now)}) and not (${missing})`;
}

/** A page-scoped projection; list filtering/counting remains in SQL before pagination. */
export async function seriesDesiredCounts(db: Db, ids: string[], now = new Date()) {
  const counts = new Map<
    string,
    { desiredEpisodeCount: number; completeEpisodeCount: number; missingEpisodeCount: number }
  >();
  if (!ids.length) return counts;
  const eligible = eligibleEpisodePredicate(now);
  const missing = await missingEpisodePredicate(db);
  const rows = await sql<{ id: string; desired_count: number; missing_count: number }>`
    select series.identity_id id,
      (select count(*) from episodes desired where desired.series_identity_id = series.identity_id and ${eligible}) desired_count,
      (select count(*) from episodes desired where desired.series_identity_id = series.identity_id and ${eligible} and ${missing}) missing_count
    from series where series.identity_id in (${sql.join(ids)})
  `.execute(db);
  for (const row of rows.rows) {
    const desiredEpisodeCount = Number(row.desired_count);
    const missingEpisodeCount = Number(row.missing_count);
    counts.set(row.id, {
      desiredEpisodeCount,
      completeEpisodeCount: desiredEpisodeCount - missingEpisodeCount,
      missingEpisodeCount,
    });
  }
  return counts;
}

function eligibleEpisodePredicate(now: Date) {
  return episodeEligibilityPredicate(now, "desired", "series");
}

function monitoredEpisodePredicate() {
  return episodeMonitoringPredicate("desired", "series");
}

/** Cheap SQL eligibility gate shared by library, Calendar, and missing Hunt candidates. */
export function episodeEligibilityPredicate(now: Date, episodeAlias: string, seriesAlias: string) {
  const airDate = sql.ref(`${episodeAlias}.air_date`);
  return sql<boolean>`${episodeMonitoringPredicate(episodeAlias, seriesAlias)}
    and ${airDate} is not null
    and ((length(${airDate}) <= 10 and ${airDate} <= ${now.toISOString().slice(0, 10)})
      or (length(${airDate}) > 10 and ${airDate} <= ${now.toISOString()}))`;
}

function episodeMonitoringPredicate(episodeAlias: string, seriesAlias: string) {
  return sql<boolean>`${sql.ref(`${episodeAlias}.monitored`)} = 1 and ${sql.ref(`${seriesAlias}.monitored`)} = 1
    and not exists (select 1 from seasons sn where sn.series_identity_id = ${sql.ref(`${seriesAlias}.identity_id`)}
      and sn.season_number = ${sql.ref(`${episodeAlias}.season_number`)} and sn.monitored = 0)`;
}

/** Shared episode projection for dated read surfaces such as Calendar. */
export async function episodeDesiredState(db: Db, ids: string[], now = new Date()) {
  const state = new Map<
    string,
    { monitored: boolean; desired: boolean; missing: boolean; hasFile: boolean }
  >();
  if (!ids.length) return state;
  const missing = await missingEpisodePredicate(db);
  const rows = await sql<{
    id: string;
    monitored: boolean | number;
    desired: boolean | number;
    missing: boolean | number;
    has_file: boolean | number;
  }>`
    select desired.identity_id id, (${monitoredEpisodePredicate()}) monitored,
      (${eligibleEpisodePredicate(now)}) desired,
      (${missing}) missing,
      (exists (select 1 from episode_representations active
        join episode_representation_files rf on rf.representation_id = active.id
        join file_assets f on f.id = rf.file_asset_id and f.missing_since is null
        where active.episode_identity_id = desired.identity_id and active.monitored = 1)
       or (not exists (select 1 from episode_representations any_rep where any_rep.episode_identity_id = desired.identity_id)
         and exists (select 1 from episode_file_mappings legacy
           join file_assets f on f.id = legacy.file_asset_id and f.missing_since is null
           where legacy.episode_identity_id = desired.identity_id))) has_file
    from episodes desired join series on series.identity_id = desired.series_identity_id
    where desired.identity_id in (${sql.join(ids)})
  `.execute(db);
  for (const row of rows.rows)
    state.set(row.id, {
      monitored: Boolean(row.monitored),
      desired: Boolean(row.desired),
      missing: Boolean(row.missing),
      hasFile: Boolean(row.has_file),
    });
  return state;
}

async function missingEpisodePredicate(db: Db) {
  const all = await new RepresentationProfileRepository(db).list("series");
  const fallback = all.find((profile) => profile.isDefault);
  const cases = all.map(
    (profile) =>
      sql`(series.representation_profile_id = ${profile.id} and ${missingSlotPredicate(profile.slots)})`
  );
  cases.push(
    sql`(series.representation_profile_id is null and ${missingSlotPredicate(fallback?.slots ?? [{ key: "default", required: true }])})`
  );
  cases.push(
    all.length
      ? sql`(series.representation_profile_id is not null and series.representation_profile_id not in (${sql.join(all.map((profile) => profile.id))}))`
      : sql`(series.representation_profile_id is not null)`
  );
  return sql<boolean>`(${sql.join(cases, sql` or `)})`;
}

function missingSlotPredicate(slots: readonly { key: string; required: boolean }[]) {
  const checks = slots.map(
    (slot) => sql`(
    ${seriesSlotSeasonGateSql(sql.ref("desired.series_identity_id"), slot.key, sql.ref("desired.season_number"))}=1 and
    (exists (select 1 from episode_representations matching where matching.episode_identity_id = desired.identity_id
      and matching.slot_key = ${slot.key} and matching.monitored = 1)
      or (${seriesSlotFallbackSql(sql.ref("desired.series_identity_id"), slot.key, slot.required, sql.ref("desired.season_number"))} = 1 and not exists
        (select 1 from episode_representations matching where matching.episode_identity_id = desired.identity_id and matching.slot_key = ${slot.key})))
    and not exists (
      select 1 from episode_representations active
      join episode_representation_files rf on rf.representation_id = active.id
      join file_assets f on f.id = rf.file_asset_id and f.missing_since is null
      where active.episode_identity_id = desired.identity_id and active.slot_key = ${slot.key} and active.monitored = 1
    )
    and not (${slot.key === "default" ? 1 : 0} = 1
      and not exists (select 1 from episode_representations any_rep where any_rep.episode_identity_id = desired.identity_id)
      and exists (select 1 from episode_file_mappings legacy
        join file_assets f on f.id = legacy.file_asset_id and f.missing_since is null
        where legacy.episode_identity_id = desired.identity_id))
  )`
  );
  return checks.length ? sql<boolean>`(${sql.join(checks, sql` or `)})` : sql<boolean>`0 = 1`;
}
