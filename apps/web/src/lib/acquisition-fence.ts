import type { QueryClient } from "@tanstack/react-query";

/**
 * The repeat fence on automatic search (see hasAcquisitionRepeatFence) asks the operator to look at
 * the current state before sending another request. It used to hold until a full reload; it now
 * lifts once that state was actually shown again: the title's attempts or decisions were fetched
 * after the search settled (or the operator explicitly allowed a new search).
 */
const settledAt = new Map<string, number>();
const keyOf = (mutationKey: readonly unknown[]) => JSON.stringify(mutationKey);

export function noteAcquisitionSettled(mutationKey: readonly unknown[], at = Date.now()): void {
  settledAt.set(keyOf(mutationKey), at);
}

/** Fresh data counts only when it was stored after the search settled. */
export function acquisitionFenceReviewed(settled: number | undefined, dataUpdatedAt: number): boolean {
  return settled !== undefined && dataUpdatedAt > settled;
}

/** Forgets the settled searches for one title and scope; a running one is never touched. */
export function releaseAcquisitionFence(qc: QueryClient, mutationKey: readonly unknown[]): number {
  const cache = qc.getMutationCache();
  const done = cache
    .findAll({ mutationKey, exact: true })
    .filter((mutation) => mutation.state.status === "success" || mutation.state.status === "error");
  for (const mutation of done) cache.remove(mutation);
  settledAt.delete(keyOf(mutationKey));
  return done.length;
}

/** Lifts the fence when the title's attempts or decisions arrive after the search settled. */
export function watchAcquisitionReview(
  qc: QueryClient,
  resourceRef: string,
  mutationKey: readonly unknown[],
  onRelease: () => void
): () => void {
  return qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const [kind, ref] = event.query.queryKey;
    if ((kind !== "attempts" && kind !== "decisions") || ref !== resourceRef) return;
    if (!acquisitionFenceReviewed(settledAt.get(keyOf(mutationKey)), event.query.state.dataUpdatedAt)) return;
    if (qc.getMutationCache().findAll({ mutationKey, exact: true }).some((mutation) => mutation.state.status === "pending"))
      return;
    if (releaseAcquisitionFence(qc, mutationKey) > 0) onRelease();
  });
}
