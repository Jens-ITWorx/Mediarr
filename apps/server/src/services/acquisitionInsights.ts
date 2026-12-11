import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { hideAdultRef, hidePrivateCorrelation } from "./adultScope.js";

/**
 * Acquisition insights (FE053 indexer value, FE054 time from airing to available), read-only and
 * local: imported grabs, the decision snapshot that chose them and episode air dates. Air dates are
 * stored without an hour, so delays are measured from the start of the air day (UTC). Nothing calls
 * an indexer and nothing changes.
 */

const DAY = 86_400_000;
/** Only episodes imported within this many days of airing count as "new" (not backlog fills). */
export const FRESH_WINDOW_DAYS = 60;
const GRAB_WINDOW_DAYS = 365;
const MAX_GRABS = 2000;

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Hours from the start of the air day to the import, or null when this was a backlog fill. */
export function airToImportHours(airDate: string | null, importedAt: string | null): number | null {
  if (!airDate || !importedAt || !/^\d{4}-\d{2}-\d{2}/.test(airDate)) return null;
  const aired = Date.parse(`${airDate.slice(0, 10)}T00:00:00Z`);
  const imported = Date.parse(importedAt);
  if (!Number.isFinite(aired) || !Number.isFinite(imported)) return null;
  const delta = imported - aired;
  if (delta < 0 || delta > FRESH_WINDOW_DAYS * DAY) return null;
  return Math.round((delta / 3_600_000) * 10) / 10;
}

/** Parse `episode:<id>` / `season:<seriesId>:<n>` refs; other refs are not episodes. */
export function episodeRef(ref: string | null): { kind: "episode"; id: string } | { kind: "season"; seriesId: string; season: number } | null {
  if (!ref) return null;
  const episode = /^episode:([A-Za-z0-9-]{1,64})$/.exec(ref);
  if (episode) return { kind: "episode", id: episode[1]! };
  const season = /^season:([A-Za-z0-9-]{1,64}):(\d{1,4})$/.exec(ref);
  if (season) return { kind: "season", seriesId: season[1]!, season: Number(season[2]) };
  return null;
}

/**
 * FE053: whether the release a grab imported was offered by its indexer alone. `null` = unknown
 * (no decision snapshot or no source evidence recorded for the winner).
 */
export function uniqueToIndexer(indexerId: string, winnerSources: readonly string[] | null): boolean | null {
  if (!winnerSources || winnerSources.length === 0) return null;
  const others = new Set(winnerSources.filter((id) => id !== indexerId));
  return winnerSources.includes(indexerId) ? others.size === 0 : null;
}

async function winnerSources(db: Db, resourceRef: string, title: string, before: string): Promise<string[] | null> {
  const snapshot = await db
    .selectFrom("decision_snapshots")
    .select("id")
    .where("resource_ref", "=", resourceRef)
    .where("winner_title", "=", title)
    .where("decided_at", "<=", before)
    .orderBy("decided_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!snapshot) return null;
  // Project only the winner's source evidence; candidate blobs can be large.
  const rows = isPostgresDb(db)
    ? await sql<{ sources: unknown }>`
        select c.value -> 'provenance' as sources
        from decision_snapshots d,
          jsonb_array_elements(case when pg_input_is_valid(d.candidates, 'jsonb') and jsonb_typeof(d.candidates::jsonb) = 'array' then d.candidates::jsonb else '[]'::jsonb end) c
        where d.id = ${snapshot.id} and c.value ->> 'title' = ${title}
        limit 1`.execute(db)
    : await sql<{ sources: unknown }>`
        select json_extract(c.value, '$.provenance') as sources
        from decision_snapshots d, json_each(case when json_valid(d.candidates) then d.candidates else '[]' end) c
        where d.id = ${snapshot.id} and json_extract(c.value, '$.title') = ${title}
        limit 1`.execute(db);
  const raw = rows.rows[0]?.sources;
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  const ids = parsed
    .map((entry) => (entry && typeof entry === "object" ? (entry as { indexerId?: unknown }).indexerId : null))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  return ids.length ? [...new Set(ids)] : null;
}

export interface IndexerValueRow {
  indexerId: string;
  name: string;
  imported: number;
  unique: number;
  /** imported grabs without a snapshot/provenance to compare against */
  unknown: number;
  medianAirToImportHours: number | null;
  freshSamples: number;
  monthlyCost: number | null;
}

export interface AcquisitionInsights {
  version: 1;
  generatedAt: string;
  windowDays: number;
  freshWindowDays: number;
  grabsExamined: number;
  truncated: boolean;
  indexers: IndexerValueRow[];
  overallMedianAirToImportHours: number | null;
  slowestSeries: { seriesId: string; title: string; medianHours: number; samples: number }[];
}

export const INDEXER_COSTS_KEY = "indexers.monthlyCosts";

export async function readIndexerCosts(db: Db): Promise<Record<string, number>> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", INDEXER_COSTS_KEY).executeTakeFirst();
  try {
    const value = JSON.parse(row?.value ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0)
    );
  } catch {
    return {};
  }
}

export async function writeIndexerCost(db: Db, indexerId: string, monthlyCost: number | null) {
  const costs = await readIndexerCosts(db);
  if (monthlyCost === null) delete costs[indexerId];
  else costs[indexerId] = Math.round(monthlyCost * 100) / 100;
  const value = JSON.stringify(costs);
  const at = new Date().toISOString();
  await db
    .insertInto("app_settings")
    .values({ key: INDEXER_COSTS_KEY, value, updated_at: at })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: at }))
    .execute();
}

/** Air-to-import samples per series (FE054), optionally for one series. */
async function freshSamples(
  db: Db,
  grabs: readonly { resource_ref: string | null; completed_at: string | null; indexer_id: string | null }[],
  onlySeries?: string
) {
  const samples: { seriesId: string; indexerId: string | null; hours: number }[] = [];
  for (const grab of grabs) {
    const ref = episodeRef(grab.resource_ref);
    if (!ref) continue;
    const episode =
      ref.kind === "episode"
        ? await db
            .selectFrom("episodes")
            .select(["series_identity_id as seriesId", "air_date as airDate"])
            .where("identity_id", "=", ref.id)
            .where("season_number", ">", 0)
            .executeTakeFirst()
        : await db
            .selectFrom("episodes")
            .select(["series_identity_id as seriesId", sql<string | null>`max(air_date)`.as("airDate")])
            .where("series_identity_id", "=", ref.seriesId)
            .where("season_number", "=", ref.season)
            .where("season_number", ">", 0)
            .groupBy("series_identity_id")
            .executeTakeFirst();
    if (!episode || (onlySeries && episode.seriesId !== onlySeries)) continue;
    const hours = airToImportHours(episode.airDate, grab.completed_at);
    if (hours !== null) samples.push({ seriesId: episode.seriesId, indexerId: grab.indexer_id, hours });
  }
  return samples;
}

const importedGrabs = (db: Db, adult: boolean, since: string) => {
  let query = db
    .selectFrom("grabs")
    .select(["grabs.id", "grabs.release_title", "grabs.resource_ref", "grabs.indexer_id", "grabs.grabbed_at", "grabs.completed_at"])
    .where("grabs.status", "=", "imported")
    .where("grabs.completed_at", "is not", null)
    .where("grabs.grabbed_at", ">=", since);
  if (!adult) query = query.where(hideAdultRef("grabs.resource_ref")).where(hidePrivateCorrelation("grabs.correlation_id"));
  return query;
};

export async function acquisitionInsights(db: Db, adult: boolean, now = new Date()): Promise<AcquisitionInsights> {
  const since = new Date(now.getTime() - GRAB_WINDOW_DAYS * DAY).toISOString();
  const grabs = await importedGrabs(db, adult, since).orderBy("grabs.grabbed_at", "desc").limit(MAX_GRABS + 1).execute();
  const truncated = grabs.length > MAX_GRABS;
  const examined = grabs.slice(0, MAX_GRABS);
  const indexers = await db.selectFrom("indexers").select(["id", "name"]).execute();
  const names = new Map(indexers.map((row) => [row.id, row.name]));
  const costs = await readIndexerCosts(db);
  const rows = new Map<string, IndexerValueRow>();
  const row = (id: string) => {
    let entry = rows.get(id);
    if (!entry) {
      entry = {
        indexerId: id,
        name: names.get(id) ?? id,
        imported: 0,
        unique: 0,
        unknown: 0,
        medianAirToImportHours: null,
        freshSamples: 0,
        monthlyCost: costs[id] ?? null,
      };
      rows.set(id, entry);
    }
    return entry;
  };
  for (const indexer of indexers) row(indexer.id);
  for (const grab of examined) {
    if (!grab.indexer_id || !grab.resource_ref) continue;
    const entry = row(grab.indexer_id);
    entry.imported++;
    const unique = uniqueToIndexer(grab.indexer_id, await winnerSources(db, grab.resource_ref, grab.release_title, grab.grabbed_at));
    if (unique === null) entry.unknown++;
    else if (unique) entry.unique++;
  }
  const samples = await freshSamples(db, examined);
  for (const entry of rows.values()) {
    const hours = samples.filter((sample) => sample.indexerId === entry.indexerId).map((sample) => sample.hours);
    entry.freshSamples = hours.length;
    entry.medianAirToImportHours = median(hours);
  }
  const bySeries = new Map<string, number[]>();
  for (const sample of samples) bySeries.set(sample.seriesId, [...(bySeries.get(sample.seriesId) ?? []), sample.hours]);
  const titles = bySeries.size
    ? await db.selectFrom("series").select(["identity_id", "title"]).where("identity_id", "in", [...bySeries.keys()]).execute()
    : [];
  const titleOf = new Map(titles.map((entry) => [entry.identity_id, entry.title]));
  return {
    version: 1,
    generatedAt: now.toISOString(),
    windowDays: GRAB_WINDOW_DAYS,
    freshWindowDays: FRESH_WINDOW_DAYS,
    grabsExamined: examined.length,
    truncated,
    indexers: [...rows.values()].sort((a, b) => b.unique - a.unique || b.imported - a.imported || a.name.localeCompare(b.name)),
    overallMedianAirToImportHours: median(samples.map((sample) => sample.hours)),
    slowestSeries: [...bySeries.entries()]
      .filter(([id]) => titleOf.has(id))
      .map(([seriesId, hours]) => ({ seriesId, title: titleOf.get(seriesId)!, medianHours: median(hours)!, samples: hours.length }))
      .sort((a, b) => b.medianHours - a.medianHours)
      .slice(0, 15),
  };
}

/** FE054 on the series detail: the median delay for one series, with its sample count. */
export async function seriesAirToImport(db: Db, seriesId: string, adult: boolean, now = new Date()) {
  const since = new Date(now.getTime() - GRAB_WINDOW_DAYS * DAY).toISOString();
  const grabs = await importedGrabs(db, adult, since)
    .where((eb) =>
      eb.or([
        eb("grabs.resource_ref", "like", `season:${seriesId}:%`),
        eb(
          "grabs.resource_ref",
          "in",
          eb.selectFrom("episodes").select(sql<string>`'episode:' || identity_id`.as("ref")).where("series_identity_id", "=", seriesId)
        ),
      ])
    )
    .orderBy("grabs.grabbed_at", "desc")
    .limit(500)
    .execute();
  const samples = await freshSamples(db, grabs, seriesId);
  const perIndexer = new Map<string, number[]>();
  for (const sample of samples)
    if (sample.indexerId) perIndexer.set(sample.indexerId, [...(perIndexer.get(sample.indexerId) ?? []), sample.hours]);
  const names = perIndexer.size
    ? new Map(
        (await db.selectFrom("indexers").select(["id", "name"]).where("id", "in", [...perIndexer.keys()]).execute()).map((row) => [row.id, row.name])
      )
    : new Map<string, string>();
  return {
    medianHours: median(samples.map((sample) => sample.hours)),
    samples: samples.length,
    freshWindowDays: FRESH_WINDOW_DAYS,
    perIndexer: [...perIndexer.entries()]
      .map(([indexerId, hours]) => ({ indexerId, name: names.get(indexerId) ?? indexerId, medianHours: median(hours)!, samples: hours.length }))
      .sort((a, b) => a.medianHours - b.medianHours),
  };
}
