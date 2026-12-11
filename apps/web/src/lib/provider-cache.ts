/** ST070 — share of a provider's cached answers that is still fresh, or null for an empty cache. */
export function cacheFreshPercent(cache: { entries: number; fresh: number }): number | null {
  if (!Number.isFinite(cache.entries) || cache.entries <= 0) return null;
  const fresh = Math.min(Math.max(cache.fresh, 0), cache.entries);
  return Math.round((fresh / cache.entries) * 100);
}
