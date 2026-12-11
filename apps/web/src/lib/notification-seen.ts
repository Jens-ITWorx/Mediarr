/**
 * VI086: which notification incidents are new since this viewer last opened the list. The mark is a
 * per-browser convenience (localStorage); when storage is unavailable nothing is marked new, so the
 * list never claims an unread state it cannot know.
 */
const KEY = "mediarr.notifications.seenAt";

export function readSeenMark(storage: Pick<Storage, "getItem"> | undefined): number | null {
  try {
    const raw = storage?.getItem(KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function writeSeenMark(storage: Pick<Storage, "setItem"> | undefined, at: number): void {
  try {
    storage?.setItem(KEY, String(Math.round(at)));
  } catch {
    // private window or blocked storage: the list simply shows nothing as new next time
  }
}

/**
 * New = seen after the previous visit. Without a previous mark (first visit, no storage) nothing is
 * new: calling every incident unread on the first visit would be noise, not information.
 */
export function isNewSince(lastSeenAt: string, mark: number | null): boolean {
  if (mark === null) return false;
  const at = Date.parse(lastSeenAt);
  return Number.isFinite(at) && at > mark;
}

/** The newest incident time, which becomes the next mark (server time, so clocks need not agree). */
export function newestSeen(lastSeenAts: readonly string[]): number | null {
  let newest: number | null = null;
  for (const value of lastSeenAts) {
    const at = Date.parse(value);
    if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
  }
  return newest;
}
