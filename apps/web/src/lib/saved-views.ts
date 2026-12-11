/**
 * Saved views (master TODO 325): a named library view is the page's URL state (filters, sort,
 * paging size, view mode), stored per browser and per page. Restoring a view navigates to it.
 */
export interface SavedView {
  name: string;
  /** the location search string, starting with "?" or empty */
  search: string;
}

const MAX_VIEWS = 20;
const key = (pathname: string) => `mediarr.views.${pathname}`;

export function readSavedViews(pathname: string): SavedView[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key(pathname)) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (view): view is SavedView =>
          typeof view === "object" &&
          view !== null &&
          typeof (view as SavedView).name === "string" &&
          typeof (view as SavedView).search === "string" &&
          ((view as SavedView).search === "" || (view as SavedView).search.startsWith("?"))
      )
      .slice(0, MAX_VIEWS);
  } catch {
    return [];
  }
}

/** Save or replace a view by name (case-insensitive), newest first, bounded. */
export function withSavedView(views: SavedView[], view: SavedView): SavedView[] {
  const name = view.name.trim().slice(0, 60);
  if (!name) return views;
  return [
    { name, search: view.search },
    ...views.filter((existing) => existing.name.toLowerCase() !== name.toLowerCase()),
  ].slice(0, MAX_VIEWS);
}

export function writeSavedViews(pathname: string, views: SavedView[]): void {
  try {
    localStorage.setItem(key(pathname), JSON.stringify(views));
  } catch {
    /* private mode — views last for this page load only */
  }
}
