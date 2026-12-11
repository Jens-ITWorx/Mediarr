/**
 * Small, pure readings of a season's episode list for the series page: placeholder titles,
 * premiere and finale marks, the average episode size and the moment a season becomes complete.
 */

export interface MarkEpisode {
  identityId: string;
  episodeNumber: number;
  title: string | null;
  airDate: string | null;
  files: readonly { missing_since?: string | null }[];
}

const PLACEHOLDER_TITLE = /^\s*(tba|tbd|to be announced|to be determined)\s*$/i;

/** FS101: a missing or placeholder title ("TBA") reads as "title to follow"; returns null then. */
export function realEpisodeTitle(title: string | null | undefined): string | null {
  if (!title || !title.trim() || PLACEHOLDER_TITLE.test(title)) return null;
  return title;
}

/**
 * FS102: the first episode of a regular season is its premiere. The last one is the finale only
 * once the season is known to be closed: a later season exists or the series has ended, so an
 * airing season never calls its newest episode a finale. Specials (season 0) get no marks.
 */
export function seasonMilestones(
  seasonNumber: number,
  episodes: readonly Pick<MarkEpisode, "identityId" | "episodeNumber">[],
  closed: boolean
): Map<string, "premiere" | "finale"> {
  const marks = new Map<string, "premiere" | "finale">();
  if (seasonNumber <= 0 || episodes.length < 2) return marks;
  let first = episodes[0]!;
  let last = episodes[0]!;
  for (const episode of episodes) {
    if (episode.episodeNumber < first.episodeNumber) first = episode;
    if (episode.episodeNumber > last.episodeNumber) last = episode;
  }
  if (first.episodeNumber === 1) marks.set(first.identityId, "premiere");
  if (closed && last.identityId !== first.identityId) marks.set(last.identityId, "finale");
  return marks;
}

/** FS085: the average size of the episodes that have a file; null when nothing is on disk. */
export function averageEpisodeBytes(sizeBytes: number | null | undefined, presentEpisodes: number): number | null {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0 || presentEpisodes <= 0)
    return null;
  return Math.round(sizeBytes / presentEpisodes);
}

const hasFile = (episode: MarkEpisode): boolean => episode.files.some((file) => !file.missing_since);

/** A season is complete when it has aired episodes and every aired episode has a file. */
export function seasonComplete(episodes: readonly MarkEpisode[], now: number = Date.now()): boolean {
  const aired = episodes.filter((episode) => {
    if (!episode.airDate) return false;
    const at = Date.parse(episode.airDate);
    return Number.isFinite(at) && at <= now;
  });
  return aired.length > 0 && aired.every(hasFile);
}

/**
 * FS084/VI039: the seasons that turned complete between two readings of the same series, so the
 * page can mark the moment once. A first reading celebrates nothing.
 */
export function newlyCompleteSeasons(
  previous: ReadonlyMap<number, boolean> | null,
  seasons: readonly { seasonNumber: number; episodes: readonly MarkEpisode[] }[],
  now: number = Date.now()
): { next: Map<number, boolean>; completed: number[] } {
  const next = new Map<number, boolean>();
  const completed: number[] = [];
  for (const season of seasons) {
    const complete = seasonComplete(season.episodes, now);
    next.set(season.seasonNumber, complete);
    if (previous && complete && previous.get(season.seasonNumber) === false && season.seasonNumber > 0)
      completed.push(season.seasonNumber);
  }
  return { next, completed };
}

/** VI037: one compact episode code everywhere in lists, "S01E05". */
export function episodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${String(seasonNumber).padStart(2, "0")}E${String(episodeNumber).padStart(2, "0")}`;
}

/**
 * FS107: an ended series that is fully in and still followed can stop being followed: nothing
 * new will come, and following only keeps searches running.
 */
export function suggestStopFollowing(input: {
  ended?: boolean | undefined;
  monitored: boolean;
  missingEpisodeCount: number;
  desiredEpisodeCount: number;
}): boolean {
  return Boolean(input.ended) && input.monitored && input.missingEpisodeCount === 0 && input.desiredEpisodeCount > 0;
}
