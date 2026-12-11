/**
 * SN026: the sidebar is one keyboard stop. Arrow keys move between its items, Home and End jump to
 * the first and last, and only one link (the current page, else the first) is in the Tab order.
 */
export function nextNavIndex(current: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp":
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** Which link carries the sidebar's single Tab stop: the active one, else the first visible one. */
export function rovingNavTarget(visible: readonly string[], active: string | null): string | null {
  if (active && visible.includes(active)) return active;
  return visible[0] ?? null;
}

/**
 * SN027: how many problems a collapsed sidebar group hides. Only the shell's own signals count
 * (a failing health check and a quiet or failed backup, both under System), so nothing is fetched
 * just for the sidebar.
 */
export function navGroupProblems(groupId: string, signals: { health: boolean; backup: boolean }): number {
  if (groupId !== "System") return 0;
  return (signals.health ? 1 : 0) + (signals.backup ? 1 : 0);
}

/**
 * SN024: where the collapsed sidebar's group flyout opens: beside the group, moved up when it would
 * run off the bottom of the window, never above the top margin.
 */
export function navFlyoutPosition(
  group: { top: number; right: number },
  itemCount: number,
  viewportHeight: number
): { top: number; left: number } {
  const margin = 8;
  const estimated = 40 + Math.max(0, itemCount) * 36;
  const top = Math.min(group.top, viewportHeight - margin - estimated);
  return { top: Math.max(margin, Math.round(top)), left: Math.round(group.right + 4) };
}