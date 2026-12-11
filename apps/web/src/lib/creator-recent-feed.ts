import { creatorRecentResponseSchema, type CreatorRecentItem, type CreatorRecentResponse } from "@mediarr/contracts/requests/creator-recent";

export function compareCreatorRecent(a: CreatorRecentItem, b: CreatorRecentItem): number {
  if (a.publishedAt === null && b.publishedAt !== null) return 1;
  if (a.publishedAt !== null && b.publishedAt === null) return -1;
  return (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "") || a.id.localeCompare(b.id);
}

export function parseCreatorRecentPage(value: unknown): CreatorRecentResponse | null {
  const result = creatorRecentResponseSchema.safeParse(value);
  if (!result.success) return null;
  const page = result.data;
  if (page.items.length > page.pageSize || (page.nextCursor !== null && page.items.length !== page.pageSize)) return null;
  if (new Set(page.items.map(item => item.id)).size !== page.items.length) return null;
  if (page.items.some((item, index) => index > 0 && compareCreatorRecent(page.items[index - 1]!, item) >= 0)) return null;
  return page;
}

/** Pages are live reads, not an immutable snapshot. Refuse overlapping or reordered pages. */
export function combineCreatorRecentPages(pages: readonly CreatorRecentResponse[]): CreatorRecentItem[] | null {
  const items = pages.flatMap(page => page.items);
  if (new Set(items.map(item => item.id)).size !== items.length) return null;
  if (new Set(pages.map(page => page.windowStartedAt)).size > 1) return null;
  if (items.some((item, index) => index > 0 && compareCreatorRecent(items[index - 1]!, item) >= 0)) return null;
  return items;
}

export function creatorRecentDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  const whole = Math.floor(seconds), hours = Math.floor(whole / 3600), minutes = Math.floor((whole % 3600) / 60), rest = whole % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}` : `${minutes}:${String(rest).padStart(2, "0")}`;
}
