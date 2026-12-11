/** FS110: a horizontal swipe needs this many pixels and must be clearly more sideways than up/down. */
export const SWIPE_MIN_PX = 60;

/**
 * FS110: what a finished touch gesture means on the phone's season view. A mostly vertical move is
 * scrolling and means nothing; left = next season, right = previous season.
 */
export function swipeDirection(dx: number, dy: number): "next" | "previous" | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return null;
  return dx < 0 ? "next" : "previous";
}

/** FS110: the season a swipe or the picker moves to, in the order shown; null at either end. */
export function adjacentSeason(
  seasonNumbers: readonly number[],
  current: number | null,
  direction: "next" | "previous"
): number | null {
  if (!seasonNumbers.length) return null;
  const index = current === null ? -1 : seasonNumbers.indexOf(current);
  if (index < 0) return direction === "next" ? seasonNumbers[0]! : null;
  const target = index + (direction === "next" ? 1 : -1);
  return target >= 0 && target < seasonNumbers.length ? seasonNumbers[target]! : null;
}
