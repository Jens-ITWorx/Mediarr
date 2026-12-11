/**
 * MA111: refreshing data that is already on screen never brings back a skeleton; the page header
 * shows a small spinning icon instead, and only when the refresh is slow enough to notice, so the
 * routine background polls of most pages do not make it flicker.
 */
export const SLOW_REFRESH_MS = 800;

/** A query refreshing data the page already shows (a first load is not a background refresh). */
export function isBackgroundRefresh(state: { data?: unknown; fetchStatus?: string }): boolean {
  return state.fetchStatus === "fetching" && state.data !== undefined;
}
