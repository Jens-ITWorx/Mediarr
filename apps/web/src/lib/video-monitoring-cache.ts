import type { QueryClient } from "@tanstack/react-query";

/** Refresh the projections of saved film or series monitoring without discarding other titles. */
export async function invalidateVideoMonitoring(qc: QueryClient, kind: "movie" | "series", id?: string): Promise<void> {
  const list = kind === "movie" ? "movies" : "series";
  const recent = kind === "movie" ? "recent-movies" : "recent-series";
  const keys = [["wanted"], ["calendar"], ["home", "this-week"], ["home", "next-upcoming"], ["home", recent]];
  keys.push(id === undefined ? [kind] : [kind, id]);
  if (id !== undefined || list !== kind) keys.push([list, "list"]);
  await Promise.all(keys.map(queryKey => qc.invalidateQueries({ queryKey })));
}
