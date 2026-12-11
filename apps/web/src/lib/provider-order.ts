/**
 * ST067: fallback order of metadata providers per domain. The server only accepts a permutation of
 * the providers a domain's refresh path already uses; this module moves entries and names the
 * provider that would answer first right now.
 */
export interface ProviderOrderRow {
  domain: string;
  chain: string[];
  order: string[];
  custom: boolean;
}

export interface ProviderAvailability {
  key: string;
  enabled: boolean;
  health: { breakerOpen: boolean } | null;
}

export function parseProviderOrderView(value: unknown): ProviderOrderRow[] | null {
  if (!value || typeof value !== "object" || !Array.isArray((value as { domains?: unknown }).domains)) return null;
  const rows: ProviderOrderRow[] = [];
  for (const item of (value as { domains: unknown[] }).domains) {
    const row = item as Record<string, unknown> | null;
    const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
    if (!row || typeof row.domain !== "string" || !strings(row.chain) || !strings(row.order) || typeof row.custom !== "boolean")
      return null;
    rows.push({ domain: row.domain, chain: row.chain, order: row.order, custom: row.custom });
  }
  return rows;
}

/** Move one entry up (-1) or down (+1); out-of-range moves return the order unchanged. */
export function moveProvider(order: readonly string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta;
  if (index < 0 || index >= order.length || target < 0 || target >= order.length) return [...order];
  const next = [...order];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** The first provider in the order that is enabled and not tripped; null when none can answer. */
export function activeProvider(order: readonly string[], providers: readonly ProviderAvailability[]): string | null {
  const byKey = new Map(providers.map((provider) => [provider.key, provider]));
  return order.find((key) => {
    const provider = byKey.get(key);
    return provider !== undefined && provider.enabled && provider.health?.breakerOpen !== true;
  }) ?? null;
}
