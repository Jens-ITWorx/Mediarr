import type { ActivityItem } from "@mediarr/contracts";

/** Whether any Activity filter narrows the list (an empty narrowed list says nothing about the rest). */
export function hasActiveFilters(filters: object): boolean {
  return Object.values(filters).some((value) => typeof value === "string" && value.trim() !== "");
}

/**
 * OP019: the newest finished work that actually completed, at most `max`, newest first. Failed,
 * cancelled or blocked history is not shown as reassurance under "nothing in progress".
 */
export function latestCompletions(items: readonly ActivityItem[], max = 3): ActivityItem[] {
  return items
    .filter((item) => item.phase === "COMPLETED" && Boolean(item.completedAt ?? item.updatedAt))
    .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))
    .slice(0, max);
}
