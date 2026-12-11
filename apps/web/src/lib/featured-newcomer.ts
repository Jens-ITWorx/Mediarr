/**
 * VI018: the newest movie or series that has arrived in the library (it has a file) in the last
 * 48 hours, for one wide card at the top of Start. Nothing qualifies → no card, never a filler.
 */
export const NEWCOMER_WINDOW_MS = 48 * 60 * 60 * 1000;

export interface NewcomerMovie {
  id: string;
  title: string;
  year: number | null;
  hasFile: boolean;
  posterUrl: string | null;
  addedAt?: string | null;
}
export interface NewcomerSeries {
  id: string;
  title: string;
  year: number | null;
  episodeFileCount: number;
  posterUrl: string | null;
  addedAt?: string | null;
}
export interface Newcomer {
  kind: "movie" | "series";
  id: string;
  title: string;
  year: number | null;
  posterUrl: string | null;
  addedAt: string;
}

export function featuredNewcomer(
  movies: readonly NewcomerMovie[] | undefined,
  series: readonly NewcomerSeries[] | undefined,
  now = Date.now()
): Newcomer | null {
  const candidates: Newcomer[] = [
    ...(movies ?? [])
      .filter((movie) => movie.hasFile)
      .map((movie) => ({ kind: "movie" as const, id: movie.id, title: movie.title, year: movie.year, posterUrl: movie.posterUrl, addedAt: movie.addedAt ?? "" })),
    ...(series ?? [])
      .filter((show) => show.episodeFileCount > 0)
      .map((show) => ({ kind: "series" as const, id: show.id, title: show.title, year: show.year, posterUrl: show.posterUrl, addedAt: show.addedAt ?? "" })),
  ].filter((item) => {
    const at = Date.parse(item.addedAt);
    return !Number.isNaN(at) && at <= now + 60_000 && now - at <= NEWCOMER_WINDOW_MS;
  });
  candidates.sort((a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt));
  return candidates[0] ?? null;
}
