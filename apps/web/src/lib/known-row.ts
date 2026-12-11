import type { QueryClient } from "@tanstack/react-query";

/** What a library list already knows about a title, shown while its detail page loads (MA025). */
export interface KnownRow {
  title: string;
  year: number | null;
  posterUrl: string | null;
}

function asKnownRow(value: unknown, id: string): KnownRow | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (row.id !== id && row.identityId !== id) return null;
  if (typeof row.title !== "string" || row.title.length === 0) return null;
  return {
    title: row.title,
    year: typeof row.year === "number" && Number.isFinite(row.year) ? row.year : null,
    posterUrl: typeof row.posterUrl === "string" && row.posterUrl.length > 0 ? row.posterUrl : null,
  };
}

/**
 * Finds the row for `id` in cached list responses: an infinite list (`pages[].items`) or a plain
 * response with an array of rows (`movies`, `series`, `items`). Bounded to that shallow shape.
 */
export function findKnownRow(datas: readonly unknown[], id: string): KnownRow | null {
  for (const data of datas) {
    if (typeof data !== "object" || data === null) continue;
    const record = data as Record<string, unknown>;
    const arrays: unknown[] = [];
    if (Array.isArray(record.pages))
      for (const page of record.pages)
        if (typeof page === "object" && page !== null) arrays.push((page as { items?: unknown }).items);
    for (const value of Object.values(record)) if (Array.isArray(value)) arrays.push(value);
    for (const rows of arrays) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const known = asKnownRow(row, id);
        if (known) return known;
      }
    }
  }
  return null;
}

/** The cached list row for a movie or series, if any list on this device already loaded it. */
export function knownListRow(qc: QueryClient, key: "movies" | "series", id: string): KnownRow | null {
  const datas = qc.getQueriesData({ queryKey: [key] }).map(([, data]) => data);
  return findKnownRow(datas, id);
}
