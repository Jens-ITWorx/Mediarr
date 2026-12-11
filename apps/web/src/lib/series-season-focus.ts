/**
 * Which seasons a series page opens on arrival, and which episode is the latest one that aired.
 * Pure so the choice is testable without a DOM.
 */
export interface FocusEpisode {
  identityId: string;
  episodeNumber: number;
  airDate: string | null;
  desiredState?: { desired: boolean; missing: boolean } | undefined;
}
export interface FocusSeason {
  seasonNumber: number;
  episodes: FocusEpisode[];
}

const aired = (airDate: string | null, now: Date): boolean => {
  if (!airDate) return false;
  const at = Date.parse(airDate);
  return Number.isFinite(at) && at <= now.getTime();
};

/** The newest regular season with a missing, desired episode; specials only when nothing else. */
export function defaultOpenSeasons(seasons: readonly FocusSeason[]): number[] {
  const missing = seasons
    .filter((season) => season.episodes.some((e) => e.desiredState?.desired && e.desiredState.missing))
    .map((season) => season.seasonNumber);
  if (missing.length === 0) return [];
  const regular = missing.filter((n) => n > 0);
  return [Math.max(...(regular.length ? regular : missing))];
}

/** The episode in this season that aired most recently (latest air date, then episode number). */
export function lastAiredEpisodeId(
  episodes: readonly FocusEpisode[],
  now: Date = new Date()
): string | null {
  let best: FocusEpisode | null = null;
  for (const episode of episodes) {
    if (!aired(episode.airDate, now)) continue;
    if (
      !best ||
      Date.parse(episode.airDate!) > Date.parse(best.airDate!) ||
      (Date.parse(episode.airDate!) === Date.parse(best.airDate!) &&
        episode.episodeNumber > best.episodeNumber)
    )
      best = episode;
  }
  return best?.identityId ?? null;
}

/** Toggle one season in the open set, returning a new set. */
export function toggleSeason(open: ReadonlySet<number>, seasonNumber: number): Set<number> {
  const next = new Set(open);
  if (next.has(seasonNumber)) next.delete(seasonNumber);
  else next.add(seasonNumber);
  return next;
}

/**
 * FS080: a season's broadcast period ("2019–2020") from its dated episodes, and for a season still
 * airing the next date an episode comes out.
 */
export function seasonPeriod(
  episodes: readonly { airDate: string | null }[],
  now: Date = new Date()
): { from: number | null; to: number | null; next: string | null } {
  let from: number | null = null;
  let to: number | null = null;
  let next: string | null = null;
  for (const { airDate } of episodes) {
    if (!airDate) continue;
    const at = Date.parse(airDate);
    if (!Number.isFinite(at)) continue;
    const year = Number(airDate.slice(0, 4));
    if (Number.isInteger(year)) {
      from = from === null ? year : Math.min(from, year);
      to = to === null ? year : Math.max(to, year);
    }
    if (at > now.getTime() && (next === null || at < Date.parse(next))) next = airDate;
  }
  return { from, to, next };
}

export type EpisodeFilter = "all" | "missing" | "present" | "upcoming";
export const EPISODE_FILTERS: readonly EpisodeFilter[] = ["all", "missing", "present", "upcoming"];

/** FS094: the quick filter above an open season's episodes. */
export function episodeMatches(
  episode: {
    airDate: string | null;
    files: readonly { missing_since?: string | null }[];
    desiredState?: { desired: boolean; missing: boolean } | undefined;
  },
  filter: EpisodeFilter,
  now: Date = new Date()
): boolean {
  if (filter === "all") return true;
  if (filter === "present") return episode.files.some((file) => !file.missing_since);
  if (filter === "missing") return Boolean(episode.desiredState?.desired && episode.desiredState.missing);
  const at = episode.airDate ? Date.parse(episode.airDate) : NaN;
  return Number.isFinite(at) && at > now.getTime();
}

/** FS096: anime seasons read and sort by absolute number; other series keep their order. */
export function orderForSeriesType<T extends { absoluteNumber?: number | null; episodeNumber: number }>(
  episodes: readonly T[],
  seriesType: string | null | undefined
): T[] {
  if (seriesType !== "anime" || !episodes.some((episode) => episode.absoluteNumber != null)) return [...episodes];
  return [...episodes].sort(
    (a, b) =>
      (a.absoluteNumber ?? Number.MAX_SAFE_INTEGER) - (b.absoluteNumber ?? Number.MAX_SAFE_INTEGER) ||
      a.episodeNumber - b.episodeNumber
  );
}

/**
 * FS078: the followed episodes of one season that are missing and already aired, without a grab on
 * its way — what "Search missing (3)" searches one by one instead of a whole season pack.
 */
export function seasonMissingTargets<
  T extends {
    airDate: string | null;
    files: readonly { missing_since?: string | null }[];
    desiredState?: { desired: boolean; missing: boolean } | undefined;
    activeTransfer?: unknown;
  },
>(episodes: readonly T[], now: Date = new Date()): T[] {
  return episodes.filter(
    (episode) =>
      episodeMatches(episode, "missing", now) &&
      !episodeMatches(episode, "upcoming", now) &&
      !episode.activeTransfer
  );
}
