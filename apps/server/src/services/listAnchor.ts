/**
 * MA052: stable paging while imports change the library. The browser asks for the next page with
 * the offset it expects AND the id of the last card it already shows. When titles were added or left
 * the view in the meantime, that card is no longer at `offset - 1`; the server finds where it sits now
 * within a bounded window around the expected position and continues right after it. So a busy
 * evening never shows a card twice or skips one. Outside the window (or when the card left the view)
 * the requested offset stands, and the browser still drops a card it already holds.
 */
export const ANCHOR_WINDOW = 200;

/** The offset right after `afterId` in a window of ids starting at `windowStart`, or null. */
export function offsetAfterAnchor(windowIds: readonly string[], windowStart: number, afterId: string): number | null {
  const index = windowIds.indexOf(afterId);
  return index < 0 ? null : windowStart + index + 1;
}

export async function anchoredOffset(
  requested: number,
  afterId: string | undefined,
  readIds: (start: number, count: number) => Promise<string[]>
): Promise<number> {
  if (!afterId || requested <= 0) return requested;
  const windowStart = Math.max(0, requested - 1 - ANCHOR_WINDOW);
  const ids = await readIds(windowStart, requested - 1 - windowStart + 1 + ANCHOR_WINDOW);
  return offsetAfterAnchor(ids, windowStart, afterId) ?? requested;
}
