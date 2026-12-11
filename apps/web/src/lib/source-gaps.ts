/**
 * SN019: titles that appear within seven days while no enabled indexer covers their media domain.
 * Podcasts come from their own feeds, so they never count as missing a source. An unknown coverage
 * answer flags nothing (a failed read is never shown as "no source").
 */
export type CoverageDomain = "movie" | "series" | "music" | "audiobook" | "book" | "comic";

const CALENDAR_TO_INDEXER: Record<string, CoverageDomain | null> = {
  movie: "movie",
  episode: "series",
  comic: "comic",
  audiobook: "audiobook",
  book: "book",
  album: "music",
  podcast: null,
};

export function readCoverage(value: unknown): Partial<Record<CoverageDomain, number>> | null {
  const domains = (value as { domains?: unknown } | null)?.domains;
  if (!domains || typeof domains !== "object") return null;
  const out: Partial<Record<CoverageDomain, number>> = {};
  for (const [key, count] of Object.entries(domains as Record<string, unknown>))
    if (typeof count === "number" && Number.isInteger(count) && count >= 0) out[key as CoverageDomain] = count;
  return out;
}

export function indexerDomainOf(calendarDomain: string): CoverageDomain | null {
  return CALENDAR_TO_INDEXER[calendarDomain] ?? null;
}

/** Whether the coverage read is worth doing: some entry this week depends on an indexer. */
export function needsCoverage(entries: readonly { domain: string; hasFile?: boolean; monitored?: boolean }[]): boolean {
  return entries.some((entry) => entry.hasFile !== true && entry.monitored !== false && indexerDomainOf(entry.domain) !== null);
}

export function entriesWithoutSource<T extends { domain: string; title: string; hasFile?: boolean; monitored?: boolean }>(
  entries: readonly T[],
  coverage: Partial<Record<CoverageDomain, number>> | null
): { domain: CoverageDomain; entries: T[] }[] {
  if (!coverage) return [];
  const groups = new Map<CoverageDomain, T[]>();
  for (const entry of entries) {
    // already on disk, or not followed: nothing will be searched for it anyway
    if (entry.hasFile === true || entry.monitored === false) continue;
    const domain = indexerDomainOf(entry.domain);
    if (!domain || coverage[domain] === undefined || coverage[domain]! > 0) continue;
    groups.set(domain, [...(groups.get(domain) ?? []), entry]);
  }
  return [...groups].map(([domain, list]) => ({ domain, entries: list }));
}
