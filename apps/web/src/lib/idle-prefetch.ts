/**
 * MA037: after Start has drawn, the first page of Downloads (active transfers) and Wanted (missing)
 * is fetched in an idle moment, so the two most visited follow-up pages open from cache. The keys
 * and addresses are exactly the ones those pages ask for on a first visit without filters
 * (idle-prefetch.test.ts reads the page sources to keep them in step); a mismatch would only cost
 * one wasted request, never wrong data.
 */
export type ReadScope = readonly [string, boolean];

export interface PrefetchPlan {
  queryKey: readonly unknown[];
  url: string;
}

export function activeDownloadsPrefetch(scope: ReadScope): PrefetchPlan {
  const activeCursor = null;
  return {
    queryKey: ["downloads", "active", activeCursor, ...scope],
    url: "/downloads?state=active&limit=50",
  };
}

export function missingWantedPrefetch(scope: ReadScope): PrefetchPlan {
  const state = "missing";
  const domain = "";
  const q = "";
  const sort = undefined;
  const cursor = undefined;
  return {
    queryKey: ["wanted", state, domain, q, sort, cursor, ...scope],
    url: `/wanted?${new URLSearchParams({ state, limit: "50" })}`,
  };
}

/** Only on a calm connection and a visible page; the data saver and hidden tabs skip it. */
export function shouldIdlePrefetch(input: { dataSaver: boolean; hidden: boolean; online: boolean }): boolean {
  return !input.dataSaver && !input.hidden && input.online;
}

/** Fresh enough that opening the page within this window does not fetch again. */
export const IDLE_PREFETCH_STALE_MS = 30_000;
