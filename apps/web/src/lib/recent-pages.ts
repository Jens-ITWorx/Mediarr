/**
 * SN011: the last detail pages you opened, for "Continue where you were" on Start. Kept in this
 * browser per account (the key carries the user id), titles only, never private (/adult) pages.
 */
export interface RecentPage {
  path: string;
  title: string;
  at: number;
}

export const RECENT_PAGES_LIMIT = 5;

const DETAIL_PATH =
  /^\/(?:movie|series|books|audiobooks|comics|games|podcasts|periodicals|collections|creators|creator-media)\/[^/]+$|^\/music\/artists\/[^/]+$/;

/** A title's own page (not a list, not settings, never a private page). */
export function isRecentDetailPath(pathname: string): boolean {
  return DETAIL_PATH.test(pathname) && !pathname.startsWith("/adult");
}

export function recentPagesKey(userId: string): string {
  return `mediarr.recent-pages.${userId}`;
}

/** Newest first, one entry per page, at most five. */
export function rememberPage(list: readonly RecentPage[], entry: RecentPage): RecentPage[] {
  const title = entry.title.trim().slice(0, 200);
  if (!title || !isRecentDetailPath(entry.path)) return [...list];
  return [{ ...entry, title }, ...list.filter((item) => item.path !== entry.path)].slice(0, RECENT_PAGES_LIMIT);
}

/** A stored list read defensively: anything malformed is dropped. */
export function parseRecentPages(raw: unknown): RecentPage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is RecentPage =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as RecentPage).path === "string" &&
        typeof (item as RecentPage).title === "string" &&
        typeof (item as RecentPage).at === "number" &&
        isRecentDetailPath((item as RecentPage).path)
    )
    .slice(0, RECENT_PAGES_LIMIT);
}

export function readRecentPages(userId: string): RecentPage[] {
  try {
    return parseRecentPages(JSON.parse(localStorage.getItem(recentPagesKey(userId)) ?? "null"));
  } catch {
    return [];
  }
}

export function storeRecentPage(userId: string, entry: RecentPage): void {
  try {
    localStorage.setItem(recentPagesKey(userId), JSON.stringify(rememberPage(readRecentPages(userId), entry)));
  } catch {
    /* private mode: the list simply does not grow */
  }
}
