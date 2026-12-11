import { isPartialCalendarDate } from "@mediarr/contracts";
import { comicMonitoringSchema, type ComicMonitoring } from "@mediarr/contracts";

export interface ComicPullEntry {
  id: string;
  date: string;
  title: string;
  detail: string | null;
  parentId: string | null;
  status: "downloaded" | "missing" | "unaired" | "unmonitored";
  releaseType: "store" | "cover" | null;
  monitoring: ComicMonitoring | null;
  posterUrl: string | null;
  posterSource: "issue" | "series" | null;
  requiresFileReview: boolean;
}

const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const day = (value: unknown): value is string =>
  typeof value === "string" && value.length === 10 && isPartialCalendarDate(value);

/** A damaged calendar response is not an empty week. Unknown date provenance stays unknown. */
export function parseComicWeeklyPull(
  value: unknown,
  range: { start: string; end: string }
): ComicPullEntry[] | null {
  if (!day(range.start) || !day(range.end) || range.start > range.end) return null;
  if (typeof value !== "object" || value === null || !("entries" in value) || !Array.isArray(value.entries))
    return null;
  const entries: ComicPullEntry[] = [];
  const ids = new Set<string>();
  for (const row of value.entries) {
    if (
      typeof row !== "object" || row === null ||
      row.domain !== "comic" ||
      !text(row.id) || ids.has(row.id) ||
      !day(row.date) || row.date < range.start || row.date > range.end ||
      !text(row.title) ||
      !(row.detail === null || typeof row.detail === "string") ||
      !(row.parentId === null || text(row.parentId)) ||
      !["downloaded", "missing", "unaired", "unmonitored"].includes(row.status)
    ) return null;
    const monitoring = row.monitoring == null ? null : comicMonitoringSchema.safeParse(row.monitoring);
    if (monitoring && (!monitoring.success || (typeof row.monitored === "boolean" && row.monitored !== monitoring.data.effective))) return null;
    const posterUrl = row.posterUrl ?? null;
    const posterSource = row.posterSource ?? null;
    if (posterUrl !== null && (typeof posterUrl !== "string" ||
      !(posterSource === "issue" && posterUrl === `/api/v1/artwork/poster/${row.id}` ||
        posterSource === "series" && row.parentId && posterUrl === `/api/v1/artwork/poster/${row.parentId}`))) return null;
    if (posterUrl === null && posterSource !== null) return null;
    if (row.requiresFileReview !== undefined && typeof row.requiresFileReview !== "boolean") return null;
    ids.add(row.id);
    entries.push({
      id: row.id,
      date: row.date,
      title: row.title,
      detail: row.detail,
      parentId: row.parentId,
      status: row.status,
      releaseType: row.releaseType === "store" || row.releaseType === "cover" ? row.releaseType : null,
      monitoring: monitoring?.success ? monitoring.data : null,
      posterUrl,
      posterSource: posterUrl === null ? null : posterSource as "issue" | "series",
      requiresFileReview: row.requiresFileReview === true,
    });
  }
  return entries;
}

/** Calendar days retain their supplied day; no timezone conversion or cover-date inference. */
export function groupComicPullDays(entries: readonly ComicPullEntry[]): {
  date: string;
  entries: ComicPullEntry[];
}[] {
  const days = new Map<string, ComicPullEntry[]>();
  for (const entry of entries) {
    const existing = days.get(entry.date) ?? [];
    existing.push(entry);
    days.set(entry.date, existing);
  }
  return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => ({
    date,
    entries: rows.sort((a, b) =>
      a.title.localeCompare(b.title, undefined, { numeric: true }) ||
      (a.parentId ?? "").localeCompare(b.parentId ?? "") || a.id.localeCompare(b.id)
    ),
  }));
}
