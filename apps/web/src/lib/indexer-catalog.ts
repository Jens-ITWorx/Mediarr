/** ST044 — one imported indexer definition as the add-indexer catalogue lists it. */
export interface IndexerCatalogEntry {
  id: string;
  name: string;
  description: string | null;
  language: string;
  privacy: "public" | "semi-private" | "private";
  protocol: "torrent" | "usenet" | null;
  url: string | null;
  needsLogin: boolean;
  inUse: boolean;
}

export interface IndexerCatalogFilter {
  query: string;
  privacy: "all" | IndexerCatalogEntry["privacy"];
  protocol: "all" | "torrent" | "usenet" | "unknown";
  language: string;
}

export const EMPTY_CATALOG_FILTER: IndexerCatalogFilter = { query: "", privacy: "all", protocol: "all", language: "all" };

/** The languages present in the catalogue, sorted, for the language filter. */
export function catalogLanguages(entries: readonly IndexerCatalogEntry[]): string[] {
  return [...new Set(entries.map((entry) => entry.language))].sort((a, b) => a.localeCompare(b));
}

/**
 * Filter and order the catalogue: every word of the query must appear in the name, id or
 * description; name matches sort first, then alphabetically.
 */
export function filterIndexerCatalog(
  entries: readonly IndexerCatalogEntry[],
  filter: IndexerCatalogFilter
): IndexerCatalogEntry[] {
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  return entries
    .filter((entry) => {
      if (filter.privacy !== "all" && entry.privacy !== filter.privacy) return false;
      if (filter.protocol !== "all" && (entry.protocol ?? "unknown") !== filter.protocol) return false;
      if (filter.language !== "all" && entry.language !== filter.language) return false;
      const haystack = `${entry.name} ${entry.id} ${entry.description ?? ""}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    })
    .map((entry) => ({ entry, nameHit: words.length > 0 && words.every((word) => entry.name.toLowerCase().includes(word)) }))
    .sort((a, b) => Number(b.nameHit) - Number(a.nameHit) || a.entry.name.localeCompare(b.entry.name))
    .map(({ entry }) => entry);
}

/** The add-form fields a chosen definition fills in; the operator still reviews and saves. */
export interface IndexerPreset {
  name: string;
  protocol: "definition";
  definitionId: string;
  url: string;
}

export function presetFromCatalog(entry: IndexerCatalogEntry): IndexerPreset {
  return { name: entry.name, protocol: "definition", definitionId: entry.id, url: entry.url ?? "" };
}
