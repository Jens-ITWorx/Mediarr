import { t } from "../i18n/messages.js";
import type { VideoLibraryFacetPage } from "@mediarr/contracts/requests/library";
import type { ListSearch } from "./library-list-search.js";

export const VIDEO_FACET_FAMILIES = ["genre", "decade", "root", "profile"] as const;
export type VideoFacetFamily = (typeof VIDEO_FACET_FAMILIES)[number];
export type VideoFacetPage = VideoLibraryFacetPage;
export type VideoLibraryFacets = Record<VideoFacetFamily, VideoFacetPage>;
export type VideoLibraryFilterSearch = Pick<ListSearch, "genre" | "decade" | "year" | "subtitle" | "rootFolderId" | "representationProfileId">;

/** Ordinary library filters; alternate upgrade views retain these without applying them. */
export function parseVideoLibraryFilters(raw: Record<string, unknown>): VideoLibraryFilterSearch {
  const result: VideoLibraryFilterSearch = {};
  for (const key of ["genre", "rootFolderId", "representationProfileId"] as const) {
    const value = raw[key];
    if (typeof value !== "string") continue;
    if (key === "genre") { if (value.trim() && value.trim().length <= 120) result.genre = value.trim(); }
    else if (value.length > 0 && value.length <= 200) result[key] = value;
  }
  const decade = typeof raw.decade === "number" ? raw.decade : typeof raw.decade === "string" && /^\d{4}$/.test(raw.decade) ? Number(raw.decade) : NaN;
  if (Number.isInteger(decade) && decade >= 1900 && decade <= 2090 && decade % 10 === 0) result.decade = decade;
  const year = typeof raw.year === "number" ? raw.year : typeof raw.year === "string" && /^\d{4}$/.test(raw.year) ? Number(raw.year) : NaN;
  if (Number.isInteger(year) && year >= 1870 && year <= 2200) result.year = year;
  if (typeof raw.subtitle === "string" && /^-?(nl|en|fr|de|es|it)$/.test(raw.subtitle)) result.subtitle = raw.subtitle;
  return result;
}
export function hasVideoLibraryFilters(search: VideoLibraryFilterSearch): boolean {
  return Boolean(search.genre || search.decade !== undefined || search.year !== undefined || search.subtitle || search.rootFolderId || search.representationProfileId);
}
/** Shared by list, facet continuation and CSV so export cannot silently broaden the selection. */
export function libraryListParams(search: ListSearch): URLSearchParams {
  const params = new URLSearchParams();
  if (search.q) params.set("q", search.q);
  if (search.filter && search.filter !== "all") params.set("filter", search.filter);
  if (search.sort && search.sort !== "title") params.set("sort", search.sort);
  if (search.order && search.order !== "asc") params.set("order", search.order);
  if (search.genre) params.set("genre", search.genre);
  if (search.decade !== undefined) params.set("decade", String(search.decade));
  if (search.year !== undefined) params.set("year", String(search.year));
  if (search.subtitle) params.set("subtitle", search.subtitle);
  if (search.rootFolderId) params.set("rootFolderId", search.rootFolderId);
  if (search.representationProfileId) params.set("representationProfileId", search.representationProfileId);
  return params;
}
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function readVideoFacetPage(value: unknown, family: VideoFacetFamily, expectedOffset?: number): VideoFacetPage {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("videoLibrary.invalidFacetPage"));
  const page = value as Record<string, unknown>;
  if (page.family !== family || !count(page.total) || !count(page.offset) || !count(page.limit) || page.limit < 1 || page.limit > 100 || (expectedOffset !== undefined && page.offset !== expectedOffset) || !Array.isArray(page.items) || page.items.length > page.limit) throw new Error(t("videoLibrary.invalidFacetPage"));
  const seen = new Set<string>();
  const items = page.items.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(t("videoLibrary.invalidFacetValue"));
    const row = item as Record<string, unknown>;
    if (typeof row.value !== "string" || !row.value || row.value.length > 200 || typeof row.label !== "string" || !row.label || row.label.length > 8192 || !count(row.count) || seen.has(row.value)) throw new Error(t("videoLibrary.invalidFacetValue"));
    if ((family === "genre" && (row.value.trim() !== row.value || row.value.length > 120)) || (family === "decade" && (!/^(19|20)\d0$/.test(row.value) || Number(row.value) > 2090))) throw new Error(t("videoLibrary.unselectableFacetValue"));
    seen.add(row.value);
    return { value: row.value, label: row.label, count: row.count };
  });
  const next = page.nextOffset;
  if (next !== null && (!count(next) || next !== page.offset + items.length || next <= page.offset || next >= page.total)) throw new Error(t("videoLibrary.invalidFacetCursor"));
  if (page.offset + items.length > page.total || (next === null && page.offset + items.length < page.total)) throw new Error(t("videoLibrary.incompleteFacetPage"));
  return { family, items, total: page.total, offset: page.offset, limit: page.limit, nextOffset: next };
}
export function readVideoLibraryFacets(value: unknown): VideoLibraryFacets {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("videoLibrary.invalidFacets"));
  const facets = value as Record<string, unknown>;
  return Object.fromEntries(VIDEO_FACET_FAMILIES.map(family => [family, readVideoFacetPage(facets[family], family, 0)])) as VideoLibraryFacets;
}
