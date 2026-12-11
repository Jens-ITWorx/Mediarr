import type { RefreshConfig } from "./orchestrator.js";
import { FALLBACK_MATRIX } from "./fallback.js";

/**
 * ST067: the operator's fallback order of metadata providers per domain. The order only permutes
 * the providers a domain's refresh path already uses; it never adds a provider, never removes one
 * and never changes merge strategies. Manual locks keep winning (the provenance layer enforces it).
 */
export const PROVIDER_ORDER_KEY = "metadata.providerOrder";

/** The provider chains the real refresh paths use, per domain (runtime and comics read these). */
export const METADATA_REFRESH_CHAINS: Readonly<Record<string, readonly string[]>> = {
  movie: ["tmdb"],
  series: ["tmdb", "tvdb"],
  book: ["openlibrary"],
  comic: FALLBACK_MATRIX.comic!.providerPriority,
};

/** A stored order is only valid as an exact permutation of the domain's chain. */
export function validProviderOrder(domain: string, order: readonly string[]): boolean {
  const chain = METADATA_REFRESH_CHAINS[domain];
  if (!chain || order.length !== chain.length) return false;
  return new Set(order).size === order.length && order.every((key) => chain.includes(key));
}

/** Read the stored map defensively: invalid entries are dropped, so the default chain applies. */
export function parseProviderOrders(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [domain, order] of Object.entries(value as Record<string, unknown>))
    if (Array.isArray(order) && order.every((key) => typeof key === "string") && validProviderOrder(domain, order as string[]))
      out[domain] = [...(order as string[])];
  return out;
}

/** Reorder a chain by the operator order; providers outside the order keep their place after it. */
function reorder(chain: readonly string[], order: readonly string[]): string[] {
  const rank = new Map(order.map((key, index) => [key, index]));
  return [...chain]
    .map((key, index) => ({ key, index }))
    .sort((a, b) => (rank.get(a.key) ?? order.length + a.index) - (rank.get(b.key) ?? order.length + b.index))
    .map((item) => item.key);
}

/** The refresh config with the operator order applied to the provider and per-field chains. */
export function applyProviderOrder(config: RefreshConfig, order: readonly string[] | undefined): RefreshConfig {
  if (!order || order.length === 0) return config;
  return {
    ...config,
    providerPriority: reorder(config.providerPriority, order),
    ...(config.fieldPriority
      ? {
          fieldPriority: Object.fromEntries(
            Object.entries(config.fieldPriority).map(([field, chain]) => [field, reorder(chain, order)])
          ),
        }
      : {}),
  };
}
