/**
 * ST120 — which "only in Prowlarr" indexers can be taken over, and exactly what each would become.
 * Mirrors the server planner (packages/migration planProwlarrTakeover); the server re-plans against
 * live Prowlarr and current Mediarr state at apply time, so this is the preview, not the authority.
 */

export interface ProwlarrMissingIndexer {
  prowlarrId: number;
  name: string;
  enable: boolean;
  protocol: string;
  privacy: string | null;
  priority?: number;
  supportsSearch?: boolean;
  reason: string;
}

export interface ProwlarrTakeoverPreviewRow {
  prowlarrId: number;
  name: string;
  protocol: "torznab" | "newznab";
  endpoint: string;
  enabled: boolean;
  priority: number | null;
}

export type ProwlarrTakeoverBlock = "unknown_protocol" | "no_search";

export function takeoverBlock(item: ProwlarrMissingIndexer): ProwlarrTakeoverBlock | null {
  if (item.protocol !== "torrent" && item.protocol !== "usenet") return "unknown_protocol";
  if (item.supportsSearch === false) return "no_search";
  return null;
}

export function takeoverPreview(
  location: string,
  missing: readonly ProwlarrMissingIndexer[],
  selected: ReadonlySet<number>
): ProwlarrTakeoverPreviewRow[] {
  const base = location.replace(/\/+$/, "");
  return missing
    .filter((item) => selected.has(item.prowlarrId) && takeoverBlock(item) === null)
    .sort((a, b) => a.prowlarrId - b.prowlarrId)
    .map((item) => ({
      prowlarrId: item.prowlarrId,
      name: `${item.name} (Prowlarr)`.slice(0, 120),
      protocol: item.protocol === "usenet" ? "newznab" : "torznab",
      endpoint: `${base}/${item.prowlarrId}/api`,
      enabled: item.enable,
      priority: typeof item.priority === "number" ? item.priority : null,
    }));
}

/** Every indexer that "Take over all" would select. */
export function takeoverEligibleIds(missing: readonly ProwlarrMissingIndexer[]): number[] {
  return missing.filter((item) => takeoverBlock(item) === null).map((item) => item.prowlarrId);
}
