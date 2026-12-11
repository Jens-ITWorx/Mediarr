interface EpisodeLike {
  identityId: string;
  episodeNumber: number;
  title: string | null;
  airDate: string | null;
}

export interface PlacedSpecial {
  special: EpisodeLike;
  /** the regular episode it aired after; null = before the season's first episode */
  afterEpisodeNumber: number | null;
}

const day = (iso: string | null): string | null =>
  iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : null;

/**
 * FS095: where each season-0 special belongs chronologically. A special joins the latest regular
 * season that had started airing by its air date, after the last episode that aired on or before
 * it. A special without an air date, or one that aired before the first season, keeps only its
 * place in season 0 — nothing is guessed.
 */
export function placeSpecials(
  seasons: readonly { seasonNumber: number; episodes: readonly EpisodeLike[] }[]
): Map<number, PlacedSpecial[]> {
  const placed = new Map<number, PlacedSpecial[]>();
  const specials = seasons.find((season) => season.seasonNumber === 0)?.episodes ?? [];
  if (!specials.length) return placed;
  const regular = seasons
    .filter((season) => season.seasonNumber > 0)
    .map((season) => ({
      seasonNumber: season.seasonNumber,
      aired: season.episodes
        .map((episode) => ({ episode, day: day(episode.airDate) }))
        .filter((entry): entry is { episode: EpisodeLike; day: string } => entry.day !== null)
        .sort((a, b) => a.day.localeCompare(b.day) || a.episode.episodeNumber - b.episode.episodeNumber),
    }))
    .filter((season) => season.aired.length > 0)
    .sort((a, b) => a.aired[0]!.day.localeCompare(b.aired[0]!.day));
  for (const special of specials) {
    const at = day(special.airDate);
    if (!at) continue;
    const home = [...regular].reverse().find((season) => season.aired[0]!.day <= at);
    if (!home) continue;
    const before = home.aired.filter((entry) => entry.day <= at);
    const list = placed.get(home.seasonNumber) ?? [];
    list.push({ special, afterEpisodeNumber: before.at(-1)?.episode.episodeNumber ?? null });
    placed.set(home.seasonNumber, list);
  }
  for (const list of placed.values())
    list.sort((a, b) => (day(a.special.airDate) ?? "").localeCompare(day(b.special.airDate) ?? ""));
  return placed;
}
