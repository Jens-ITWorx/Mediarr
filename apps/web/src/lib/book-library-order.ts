import type { OrderKey, OrderStep } from "./worker-order.js";

/** MA047: the book library's sort choices, as worker sort keys and steps (same order as before). */
export type BookLibrarySort = "title" | "author" | "year" | "wanted" | "size-asc" | "size-desc";

export function bookSortKeys(
  sort: BookLibrarySort,
  work: { title: string; identityId: string; year?: number | null; sizeBytes?: number | null },
  authorName: string,
  wantedCount: number | null
): OrderKey[] {
  if (sort === "size-asc" || sort === "size-desc")
    return [typeof work.sizeBytes === "number" && work.sizeBytes >= 0 ? work.sizeBytes : null, work.identityId];
  if (sort === "author") return [authorName, work.title];
  // a book without a year counts as year 0, so it sorts after every dated book (newest first)
  if (sort === "year") return [work.year ?? 0, work.title];
  if (sort === "wanted" && wantedCount !== null) return [wantedCount, work.title];
  return [work.title];
}

export function bookSortSteps(sort: BookLibrarySort, wantedAvailable: boolean): OrderStep[] {
  if (sort === "size-asc" || sort === "size-desc")
    return [
      { kind: "number", dir: sort === "size-asc" ? "asc" : "desc" },
      { kind: "text", dir: "asc" },
    ];
  if (sort === "author")
    return [
      { kind: "text", dir: "asc" },
      { kind: "text", dir: "asc" },
    ];
  if (sort === "year" || (sort === "wanted" && wantedAvailable))
    return [
      { kind: "number", dir: "desc" },
      { kind: "text", dir: "asc" },
    ];
  return [{ kind: "text", dir: "asc" }];
}
