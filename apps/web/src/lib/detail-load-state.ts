/**
 * How a detail page shows its main query: a failed first load replaces the page with the error,
 * but a failed background refresh keeps the loaded data on screen and adds a retry banner.
 */
export type DetailLoadState = "loading" | "failed" | "stale" | "ready";

export function detailLoadState(query: { isPending: boolean; isError: boolean; data: unknown }): DetailLoadState {
  if (query.data === undefined || query.data === null) return query.isPending ? "loading" : query.isError ? "failed" : "loading";
  return query.isError ? "stale" : "ready";
}
