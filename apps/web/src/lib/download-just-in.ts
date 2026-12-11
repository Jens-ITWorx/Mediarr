/**
 * VI012: a finished download does not just vanish from the queue. Downloads that were imported in the
 * last few hours form a "Just in" group (poster, link to the title), and a download that finished
 * while the page was open gets a short check animation when it lands there. Read from the history
 * page the Downloads screen already loads: no extra request, no invented completion times.
 */
export const JUST_IN_WINDOW_MS = 3 * 60 * 60 * 1000;
export const JUST_IN_MAX = 6;

export interface JustInCandidate {
  id: string;
  status: string;
  completedAt: string | null;
}

/** Imported downloads completed within the window, newest first, at most `max`. */
export function justInRows<T extends JustInCandidate>(
  history: readonly T[],
  now: number,
  windowMs: number = JUST_IN_WINDOW_MS,
  max: number = JUST_IN_MAX
): T[] {
  return history
    .filter((row) => {
      if (row.status !== "imported" || !row.completedAt) return false;
      const at = Date.parse(row.completedAt);
      return Number.isFinite(at) && at <= now + 60_000 && now - at <= windowMs;
    })
    .sort((a, b) => Date.parse(b.completedAt!) - Date.parse(a.completedAt!))
    .slice(0, max);
}

/**
 * The ids that left the active queue since the previous poll and are now imported: these were seen
 * finishing during this visit and get the check animation. The first poll has nothing to compare.
 */
export function finishedDuringVisit(
  previousActive: ReadonlySet<string> | null,
  currentActive: ReadonlySet<string>,
  imported: readonly { id: string }[]
): string[] {
  if (previousActive === null) return [];
  return imported.filter((row) => previousActive.has(row.id) && !currentActive.has(row.id)).map((row) => row.id);
}
