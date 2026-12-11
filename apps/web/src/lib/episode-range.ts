/**
 * FS089 — shift-click on an episode's monitor box sets the whole run between the last box the
 * operator clicked and this one, in the order the season shows them, in one batch request.
 * Returns null when there is no usable anchor (first click, or the anchor is not in this list),
 * so the caller falls back to the single-episode toggle.
 */
export function episodeRange(
  orderedIds: readonly string[],
  anchorId: string | null,
  targetId: string
): string[] | null {
  if (!anchorId || anchorId === targetId) return null;
  const from = orderedIds.indexOf(anchorId);
  const to = orderedIds.indexOf(targetId);
  if (from < 0 || to < 0) return null;
  const [start, end] = from < to ? [from, to] : [to, from];
  return orderedIds.slice(start, end + 1);
}
