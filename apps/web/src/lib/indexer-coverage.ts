/**
 * ST046 — how many healthy indexers search each media domain, read from their Newznab/Torznab
 * categories. An indexer without categories is asked for everything, so it counts everywhere.
 */
export type CoverageDomain = "movie" | "series" | "music" | "audiobook" | "book" | "comic";

/** Newznab category ranges per domain (2000 movies, 5000 TV, 3000 audio, 7000 books). */
const RANGES: Record<CoverageDomain, (category: number) => boolean> = {
  movie: (c) => c >= 2000 && c < 3000,
  series: (c) => c >= 5000 && c < 6000,
  music: (c) => c >= 3000 && c < 4000 && c !== 3030,
  audiobook: (c) => c === 3000 || c === 3030,
  book: (c) => c === 7000 || (c >= 7010 && c < 7030) || (c > 7030 && c < 8000),
  comic: (c) => c === 7000 || c === 7030,
};

export const COVERAGE_DOMAINS: readonly CoverageDomain[] = [
  "movie",
  "series",
  "music",
  "audiobook",
  "book",
  "comic",
];

export interface DomainCoverage {
  domain: CoverageDomain;
  healthy: number;
  configured: number;
}

export function indexerCoverage(
  rows: readonly {
    enabled: boolean;
    state: string;
    categories: readonly number[];
    /** ST045: domains this indexer is switched off for; absent = on everywhere. */
    disabledDomains?: readonly string[];
  }[]
): DomainCoverage[] {
  return COVERAGE_DOMAINS.map((domain) => {
    const serving = rows.filter(
      (row) =>
        row.enabled &&
        !(Array.isArray(row.disabledDomains) && row.disabledDomains.includes(domain)) &&
        (row.categories.length === 0 || row.categories.some((category) => RANGES[domain](category)))
    );
    return {
      domain,
      configured: serving.length,
      healthy: serving.filter((row) => row.state === "healthy" || row.state === "untested").length,
    };
  });
}
