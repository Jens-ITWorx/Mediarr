import type { Db } from "@mediarr/database";
import { INDEXER_DOMAINS, indexerServesDomain, type IndexerDomain } from "@mediarr/indexers";

/**
 * SN019: how many enabled indexers can serve each media domain, from Mediarr's own indexer rows
 * (enabled flag, per-domain switch, configured Newznab/Torznab categories). An indexer without
 * configured categories is searched unfiltered and therefore counts for every domain it is on for.
 * Read-only; returns counts only (no names, URLs or keys).
 */
const CATEGORY_MATCH: Record<IndexerDomain, (category: number) => boolean> = {
  movie: (c) => c >= 2000 && c < 3000,
  series: (c) => c >= 5000 && c < 6000,
  music: (c) => c >= 3000 && c < 4000 && c !== 3030,
  audiobook: (c) => c === 3030 || c === 3000,
  book: (c) => c >= 7000 && c < 8000 && c !== 7030,
  comic: (c) => c === 7030 || c === 7000,
};

export function categoriesCover(domain: IndexerDomain, categories: readonly number[]): boolean {
  return categories.length === 0 || categories.some(CATEGORY_MATCH[domain]);
}

function parse(raw: string): number[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((c): c is number => typeof c === "number" && Number.isInteger(c) && c >= 0) : [];
  } catch {
    return [];
  }
}

export async function indexerDomainCoverage(db: Db): Promise<Record<IndexerDomain, number>> {
  const rows = await db.selectFrom("indexers").select(["categories", "disabled_domains"]).where("enabled", "=", 1).execute();
  const out = Object.fromEntries(INDEXER_DOMAINS.map((domain) => [domain, 0])) as Record<IndexerDomain, number>;
  for (const row of rows) {
    const categories = parse(row.categories);
    for (const domain of INDEXER_DOMAINS)
      if (indexerServesDomain(row, domain) && categoriesCover(domain, categories)) out[domain]++;
  }
  return out;
}
