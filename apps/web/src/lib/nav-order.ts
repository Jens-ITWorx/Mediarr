/**
 * SN025: the account's own order of the media types in the Library menu group. Items the saved
 * order does not name keep their default place after the named ones, so a new media type never
 * disappears and a removed one is simply skipped.
 */
export function orderNavItems<T extends { to: string }>(items: readonly T[], order: readonly string[] | undefined): T[] {
  if (!order || order.length === 0) return [...items];
  const rank = new Map(order.map((to, index) => [to, index]));
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ra = rank.get(a.item.to);
      const rb = rank.get(b.item.to);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.index - b.index;
    })
    .map(({ item }) => item);
}

/** The order after moving one item a step up (-1) or down (+1); unchanged at either end. */
export function moveNavItem(current: readonly string[], to: string, delta: -1 | 1): string[] {
  const order = [...current];
  const index = order.indexOf(to);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= order.length) return order;
  [order[index], order[target]] = [order[target]!, order[index]!];
  return order;
}

/** The order after dropping `dragged` on `target` (it takes the target's place). */
export function dropNavItem(current: readonly string[], dragged: string, target: string): string[] {
  if (dragged === target) return [...current];
  const order = current.filter((to) => to !== dragged);
  const at = order.indexOf(target);
  if (at < 0 || !current.includes(dragged)) return [...current];
  const draggedIndex = current.indexOf(dragged);
  const targetIndex = current.indexOf(target);
  order.splice(draggedIndex < targetIndex ? at + 1 : at, 0, dragged);
  return order;
}
