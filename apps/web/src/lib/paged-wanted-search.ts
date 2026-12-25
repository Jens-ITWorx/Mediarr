import type { QueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "./api.js";
import { hasAcquisitionRepeatFence } from "./acquisition-search.js";
import { requireLibraryBatchAuthority } from "./library-batch-authority.js";
import { MAX_BULK_SEARCH, runWantedBulkSearch, type WantedBulkResult, type WantedSearchTarget } from "./wanted-bulk-search.js";

// Freeze page membership by identity on first interaction. A refreshed list can shrink
// after dispatch. Never move an unprocessed item back onto a previously searched page.
export function wantedSearchPage(
  wanted: readonly WantedSearchTarget[],
  index: number,
  order: readonly string[] = []
) {
  const live = new Map(wanted.map(target => [target.resourceRef, target]));
  const sequence = [...new Set([...order, ...live.keys()])];
  const pages = new Map<number, WantedSearchTarget[]>();
  sequence.forEach((ref, position) => {
    const target = live.get(ref);
    if (!target) return;
    const key = Math.floor(position / MAX_BULK_SEARCH);
    const rows = pages.get(key) ?? [];
    rows.push(target);
    pages.set(key, rows);
  });
  const keys = [...pages.keys()];
  const page = keys.find(key => key >= index) ?? keys.at(-1) ?? 0;
  const previous = keys.findLast(key => key < page);
  const next = keys.find(key => key > page);
  const offset = keys.reduce((sum, key) => sum + (key < page ? pages.get(key)!.length : 0), 0);
  return { page, previous, next, offset, total: live.size, targets: pages.get(page) ?? [], sequence };
}

export function runWantedPage(
  qc: QueryClient,
  scope: readonly [string, boolean],
  targets: WantedSearchTarget[],
  current: () => boolean,
  progress: (value: WantedBulkResult) => void
) {
  const permitted = (own: number) => {
    if (!current() || qc.isMutating({ mutationKey: ["automatic-acquisition"] }) > own ||
        (typeof document !== "undefined" && document.visibilityState === "hidden") ||
        (typeof navigator !== "undefined" && navigator.onLine === false)) return false;
    try { requireLibraryBatchAuthority(qc, scope, true); return true; } catch { return false; }
  };
  return runWantedBulkSearch(targets, async ({ resourceRef }) => {
    // Share evidence with the per-issue controls and story arcs, including uncertain responses.
    const mutationKey = ["automatic-acquisition", resourceRef, ...scope];
    const history = qc.getMutationCache().findAll({ mutationKey, exact: true }).map(m => m.state);
    if (history.some(m => m.status === "pending") || hasAcquisitionRepeatFence(history))
      throw new Error(t("mediaSearchActions.reviewCurrentState"));
    const request = qc.getMutationCache().build(qc, {
      mutationKey, gcTime: Infinity, retry: false, networkMode: "always",
      mutationFn: () => {
        if (!permitted(1)) throw new Error(t("mediaSearchActions.reviewCurrentState"));
        return api<unknown>("/search/acquire", { method: "POST", body: JSON.stringify({ resourceRef }) });
      },
    });
    try { return await request.execute(undefined); }
    finally {
      void qc.invalidateQueries({ queryKey: ["attempts", resourceRef] });
      void qc.invalidateQueries({ queryKey: ["decisions", resourceRef] });
    }
  }, () => permitted(0), progress);
}
