/**
 * FS075 + OM050 — pure helpers for interactive search.
 *
 * Pack contents are derived from two honest sources only: the release title's parsed season and
 * episode claims, and the library's own episode list with present files. A "full season" claim is
 * expanded to the episodes the library KNOWS for that season, and the UI says so; nothing here
 * pretends to know the files inside a release.
 */

export interface PackParsedClaims {
  seasons?: number[];
  episodes?: number[];
  isFullSeason?: boolean;
  isMultiSeason?: boolean;
  isCompleteSeries?: boolean;
}

export interface CoverageEpisode {
  episodeNumber: number;
  monitored: boolean;
  hasFile: boolean;
}

export interface PackCoverage {
  seasons: { seasonNumber: number; episodes: CoverageEpisode[] }[];
}

export type PackBasis = "listed" | "full-season";

export interface PackSeasonContents {
  seasonNumber: number;
  basis: PackBasis;
  /** false when the library has no record of this season at all */
  seasonKnown: boolean;
  /** episodes the pack claims, in order; `known` false = not in the library's episode list */
  episodes: { episodeNumber: number; known: boolean; hasFile: boolean }[];
  have: number;
  missing: number[];
}

export interface PackContents {
  seasons: PackSeasonContents[];
  /** sum over seasons; only counts episodes the library knows */
  totalKnown: number;
  totalHave: number;
}

/** A release that claims more than one episode (season, multi-season or episode range). */
export function isPackClaim(parsed: PackParsedClaims | null | undefined): boolean {
  if (!parsed) return false;
  if (parsed.isFullSeason || parsed.isMultiSeason || parsed.isCompleteSeries) return true;
  return (parsed.episodes?.length ?? 0) > 1;
}

export function packContents(
  parsed: PackParsedClaims | null | undefined,
  coverage: PackCoverage | null | undefined
): PackContents | null {
  if (!parsed || !coverage || !isPackClaim(parsed)) return null;
  const bySeason = new Map(coverage.seasons.map((season) => [season.seasonNumber, season]));
  const claimedSeasons = [...new Set(parsed.seasons ?? [])].sort((a, b) => a - b);
  const listed = [...new Set(parsed.episodes ?? [])].sort((a, b) => a - b);
  const seasonNumbers =
    claimedSeasons.length > 0
      ? claimedSeasons
      : parsed.isCompleteSeries
        ? coverage.seasons.map((season) => season.seasonNumber).filter((n) => n > 0)
        : [];
  if (seasonNumbers.length === 0) return null;
  const seasons = seasonNumbers.map((seasonNumber): PackSeasonContents => {
    const known = bySeason.get(seasonNumber);
    const useListed = seasonNumbers.length === 1 && listed.length > 1;
    const numbers = useListed
      ? listed
      : (known?.episodes.map((episode) => episode.episodeNumber) ?? []).sort((a, b) => a - b);
    const episodes = numbers.map((episodeNumber) => {
      const episode = known?.episodes.find((item) => item.episodeNumber === episodeNumber);
      return { episodeNumber, known: episode !== undefined, hasFile: episode?.hasFile === true };
    });
    return {
      seasonNumber,
      basis: useListed ? "listed" : "full-season",
      seasonKnown: known !== undefined,
      episodes,
      have: episodes.filter((episode) => episode.hasFile).length,
      missing: episodes
        .filter((episode) => episode.known && !episode.hasFile)
        .map((episode) => episode.episodeNumber),
    };
  });
  return {
    seasons,
    totalKnown: seasons.reduce(
      (sum, season) => sum + season.episodes.filter((episode) => episode.known).length,
      0
    ),
    totalHave: seasons.reduce((sum, season) => sum + season.have, 0),
  };
}

/** Compact episode list: [1,2,3,5] -> "E01–E03, E05". */
export function episodeRanges(numbers: readonly number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const parts: string[] = [];
  const label = (n: number) => `E${String(n).padStart(2, "0")}`;
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]!;
    let end = start;
    while (i + 1 < sorted.length && sorted[i + 1] === end + 1) end = sorted[++i]!;
    parts.push(start === end ? label(start) : `${label(start)}–${label(end)}`);
  }
  return parts.join(", ");
}

/**
 * OM050: a release title that calls itself abridged. "abridged" and "unabridged" are separate word
 * tokens, matching the server's audiobook claim policy; other languages are not guessed.
 */
export function isAbridgedClaim(title: string): boolean {
  const tokens = title.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u);
  return tokens.includes("abridged") && !tokens.includes("unabridged");
}
