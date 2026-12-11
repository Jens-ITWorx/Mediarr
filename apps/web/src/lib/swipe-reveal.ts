/**
 * OP044 — on a phone, swiping a download left reveals its quick actions. A swipe counts only when
 * it is clearly horizontal and long enough; vertical scrolling never triggers it.
 */
export const SWIPE_REVEAL_DISTANCE = 56;
export const SWIPE_MAX_OFFSET = 96;

export type SwipeOutcome = "reveal" | "hide" | "none";

export function swipeOutcome(dx: number, dy: number, revealed: boolean): SwipeOutcome {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return "none";
  if (Math.abs(dx) < SWIPE_REVEAL_DISTANCE || Math.abs(dx) < Math.abs(dy) * 1.5) return "none";
  if (dx < 0 && !revealed) return "reveal";
  if (dx > 0 && revealed) return "hide";
  return "none";
}

/** The visual drag offset while the finger moves (left only, bounded; none for vertical moves). */
export function swipeDragOffset(dx: number, dy: number, revealed: boolean): number {
  if (!Number.isFinite(dx) || Math.abs(dx) < Math.abs(dy)) return 0;
  if (revealed) return 0;
  return Math.max(-SWIPE_MAX_OFFSET, Math.min(0, dx));
}
