/**
 * FS114: collection members in viewing order. "release" sorts by year (members without a year go
 * last, keeping their saved place among themselves); "saved" is the order stored on the server.
 */
export type CollectionOrder = "release" | "saved";

export function orderCollectionMembers<T extends { position: number; year: number | null }>(
  members: readonly T[],
  order: CollectionOrder
): T[] {
  const bySaved = [...members].sort((a, b) => a.position - b.position);
  if (order === "saved") return bySaved;
  const year = (member: T) =>
    typeof member.year === "number" && Number.isFinite(member.year) ? member.year : Number.POSITIVE_INFINITY;
  return bySaved.sort((a, b) => year(a) - year(b) || a.position - b.position);
}

/** A copy with the item at `index` moved one step; null when the move would leave the list. */
export function moveCollectionMember<T>(items: readonly T[], index: number, delta: -1 | 1): T[] | null {
  const target = index + delta;
  if (!Number.isInteger(index) || index < 0 || index >= items.length || target < 0 || target >= items.length)
    return null;
  const next = [...items];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}
