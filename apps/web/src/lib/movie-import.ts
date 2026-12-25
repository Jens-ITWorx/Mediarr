/** Library import (owner decision 2026-12-16): TMDB matches for a movie folder without an NFO. */
export interface MovieImportMatch {
  tmdbId: string;
  title: string;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  libraryMovieId: string | null;
}

export interface MovieImportSuggestion {
  guess: { title: string; year: number | null };
  tagged: boolean;
  tmdbConfigured: boolean;
  matches: MovieImportMatch[];
}

/** The TMDB movie the operator confirmed, tied to the candidate it was confirmed for. */
export interface MovieImportChoice {
  candidateId: string;
  tmdbId: string;
  title: string;
  year: number | null;
}

export function movieImportSuggestPath(
  rootId: string,
  relativePath: string,
  search: { q: string; year: string } | null
): string {
  const params = new URLSearchParams({ rootId, relativePath });
  if (search?.q) params.set("q", search.q);
  if (search?.q && /^[0-9]{4}$/.test(search.year)) params.set("year", search.year);
  return `/recovery/video/reconstruct/suggest?${params}`;
}

/** A confirmed TMDB movie applies only to the candidate it was chosen for. */
export function movieImportTmdbId(
  choice: MovieImportChoice | null,
  candidateId: string | null
): string | null {
  return choice && choice.candidateId === candidateId ? choice.tmdbId : null;
}
