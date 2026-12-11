import type { Db } from "@mediarr/database";
import { readSeriesEpisodeOrderNumbers } from "@mediarr/domain";
import type { DecisionPolicy, DurationFacts, RuntimeFact } from "@mediarr/release-engine";

type FactRow = {
  identity_id: string;
  value: string;
  source_provider: string;
  source_id: string | null;
  fetched_at: string;
  stale: number;
};
function decode(row: FactRow): unknown {
  if (
    row.stale !== 0 ||
    !row.source_provider.trim() ||
    !Number.isFinite(Date.parse(row.fetched_at))
  )
    return null;
  try {
    return JSON.parse(row.value) as unknown;
  } catch {
    return null;
  }
}
function runtime(row: FactRow | undefined): RuntimeFact | null {
  if (!row) return null;
  const minutes = decode(row);
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  return {
    minutes,
    identityId: row.identity_id,
    sourceProvider: row.source_provider,
    sourceId: row.source_id,
    fetchedAt: row.fetched_at,
  };
}
export function requiresDurationFacts(policy?: DecisionPolicy): boolean {
  return Object.values(policy?.sizeLimits ?? {}).some(
    (limit) => "unit" in limit && limit.unit === "MiB/min"
  );
}
/** Includes unmonitored episodes: a season pack's bytes include those too. */
export async function loadDurationFacts(
  db: Db,
  target: { movieId: string } | { seriesId: string }
): Promise<DurationFacts> {
  if ("movieId" in target) {
    const row = await db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "=", target.movieId)
      .where("field", "=", "runtime")
      .executeTakeFirst();
    const fact = runtime(row);
    return fact ? { movie: fact } : {};
  }
  const rows = await db
    .selectFrom("episodes")
    .leftJoin("metadata_fields", (join) =>
      join
        .onRef("metadata_fields.identity_id", "=", "episodes.identity_id")
        .on("metadata_fields.field", "=", "runtime")
    )
    .select([
      "episodes.identity_id",
      "episodes.season_number",
      "episodes.episode_number",
      "episodes.absolute_number",
      "episodes.air_date",
      "metadata_fields.value",
      "metadata_fields.source_provider",
      "metadata_fields.source_id",
      "metadata_fields.fetched_at",
      "metadata_fields.stale",
    ])
    .where("episodes.series_identity_id", "=", target.seriesId)
    .orderBy("episodes.season_number")
    .orderBy("episodes.episode_number")
    .execute();
  const order = await readSeriesEpisodeOrderNumbers(db, target.seriesId);
  const episodes = rows.map((row) => ({
    season: order.members.get(row.identity_id)?.season ?? row.season_number,
    episode: order.members.get(row.identity_id)?.episode ?? row.episode_number,
    ...(order.kind === "absolute"
      ? { absoluteEpisode: order.members.get(row.identity_id)!.absolute! }
      : order.kind === "aired" && row.absolute_number != null
        ? { absoluteEpisode: row.absolute_number }
        : {}),
    ...(order.kind === "aired" && row.air_date != null ? { airDate: row.air_date } : {}),
    runtime:
      row.value != null &&
      row.source_provider != null &&
      row.fetched_at != null &&
      row.stale != null
        ? runtime({
            ...row,
            value: row.value,
            source_provider: row.source_provider,
            fetched_at: row.fetched_at,
            stale: row.stale,
          })
        : null,
  }));
  // Canonical season-coverage metadata does not prove a provider's alternate cuts.
  // Individual runtimes retain their canonical identity while numbering follows the selection.
  if (order.kind !== "aired") return { episodes, seasons: [] };
  const coverage = await db
    .selectFrom("metadata_fields")
    .selectAll()
    .where("identity_id", "=", target.seriesId)
    .where("field", "like", "seasonCoverage:%")
    .execute();
  const seasons: NonNullable<DurationFacts["seasons"]> = [];
  for (const row of coverage) {
    const match = /^seasonCoverage:(\d+)$/.exec(row.field);
    const season = match ? Number(match[1]) : NaN;
    const numbers = decode(row);
    if (
      !Number.isSafeInteger(season) ||
      !Array.isArray(numbers) ||
      numbers.length === 0 ||
      !numbers.every((n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0) ||
      new Set(numbers).size !== numbers.length
    )
      continue;
    const local = episodes.filter((ep) => ep.season === season);
    if (local.length !== numbers.length || !local.every((ep) => numbers.includes(ep.episode)))
      continue;
    seasons.push({
      season,
      episodes: numbers as number[],
      sourceProvider: row.source_provider,
      sourceId: row.source_id,
      fetchedAt: row.fetched_at,
    });
  }
  return { episodes, seasons };
}
