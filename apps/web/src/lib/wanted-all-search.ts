import { MAX_BULK_SEARCH, type WantedBulkResult, type WantedSearchTarget } from "./wanted-bulk-search.js";

/** "Search all" walks the whole Wanted list, not just the 25 selectable rows of one page. */
export const MAX_ALL_SEARCH = 500;
const MAX_PAGES = 100;

/**
 * Reads the Wanted list page by page (following the server cursor) and keeps the rows that can be
 * searched, until the list ends, the cap is reached or the run is stopped. A cursor seen twice
 * ends the walk, so a server that repeats a page cannot loop it.
 */
export async function collectWantedTargets<Item>(
  readPage: (cursor: string | null) => Promise<{ items: readonly Item[]; nextCursor: string | null }>,
  pick: (item: Item) => WantedSearchTarget | null,
  canContinue: () => boolean,
  limit = MAX_ALL_SEARCH
): Promise<{ targets: WantedSearchTarget[]; truncated: boolean }> {
  const targets = new Map<string, WantedSearchTarget>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES && canContinue(); page++) {
    const result = await readPage(cursor);
    for (const item of result.items) {
      const target = pick(item);
      if (!target || targets.has(target.resourceRef)) continue;
      if (targets.size >= limit) return { targets: [...targets.values()], truncated: true };
      targets.set(target.resourceRef, target);
    }
    if (!result.nextCursor || seen.has(result.nextCursor)) return { targets: [...targets.values()], truncated: false };
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  return { targets: [...targets.values()], truncated: cursor !== null };
}

export function emptyWantedResult(targets: readonly WantedSearchTarget[]): WantedBulkResult {
  return {
    requested: targets.length,
    completed: 0,
    grabbed: 0,
    noMatch: 0,
    deferred: 0,
    failed: 0,
    failures: [],
    outcomes: [],
    retryable: [],
    remaining: [...targets],
  };
}

/** The finished batches plus the running one; everything not yet sent counts as remaining. */
export function mergeWantedResults(
  done: WantedBulkResult,
  current: WantedBulkResult,
  notStarted: readonly WantedSearchTarget[]
): WantedBulkResult {
  return {
    requested: done.requested,
    completed: done.completed + current.completed,
    grabbed: done.grabbed + current.grabbed,
    noMatch: done.noMatch + current.noMatch,
    deferred: done.deferred + current.deferred,
    failed: done.failed + current.failed,
    failures: [...done.failures, ...current.failures],
    outcomes: [...done.outcomes, ...current.outcomes],
    retryable: [...done.retryable, ...current.retryable],
    remaining: [...current.remaining, ...notStarted],
  };
}

/** Runs the targets in batches of the bulk-search size, one batch after another. */
export async function runWantedSearchInBatches(
  targets: readonly WantedSearchTarget[],
  runBatch: (batch: WantedSearchTarget[], report: (current: WantedBulkResult) => WantedBulkResult) => Promise<WantedBulkResult>,
  canContinue: () => boolean
): Promise<WantedBulkResult> {
  let done = { ...emptyWantedResult(targets), remaining: [] as WantedSearchTarget[] };
  for (let start = 0; start < targets.length; start += MAX_BULK_SEARCH) {
    const batch = targets.slice(start, start + MAX_BULK_SEARCH);
    const notStarted = targets.slice(start + MAX_BULK_SEARCH);
    if (!canContinue()) return { ...done, remaining: [...batch, ...notStarted] };
    const result = await runBatch(batch, (current) => mergeWantedResults(done, current, notStarted));
    done = mergeWantedResults(done, result, []);
    if (result.remaining.length > 0) return { ...done, remaining: [...result.remaining, ...notStarted] };
  }
  return done;
}
