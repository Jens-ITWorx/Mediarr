/** Pure URL state shared by lists, export and privacy-cache key validation. */
import { libraryListParams, parseVideoLibraryFilters } from "./video-library-filters.js";
import { parseVideoLibraryJump, serializeVideoLibraryJump, type LetterJumpToken, type DecadeJumpToken } from "./video-library-jump.js";

export const LIST_FILTERS = [
  "all",
  "monitored",
  "unmonitored",
  "missing",
  // FS001: wanted movies that have not reached their minimum availability (not in Missing)
  "notyet",
  "available",
  // FE002: from the media server's recorded play state (Movies and Series)
  "unwatched",
  "partial",
  "watched",
  // VI042: movies at a resolution tier (the quality bar above the movie grid)
  "quality-2160p",
  "quality-1080p",
  "quality-720p",
  "quality-sd",
  // SN009: titles without poster artwork (linked from the Start quality card)
  "noartwork",
] as const;
export type ListFilter = (typeof LIST_FILTERS)[number];
export const LIST_SORTS = ["title", "year", "added", "size", "quality", "imported"] as const;
export type ListSort = (typeof LIST_SORTS)[number];
export type ListOrder = "asc" | "desc";

export interface ListSearch {
  genre?: string | undefined;
  decade?: number | undefined;
  /** FE115: exact release year and subtitle presence ("nl") or absence ("-nl") */
  year?: number | undefined;
  subtitle?: string | undefined;
  rootFolderId?: string | undefined;
  representationProfileId?: string | undefined;
  /** Captured completed upgrades; independent from prospective upgrade worklist. */
  recentUpgraded?: boolean | undefined;
  upgradeDays?: 7 | 30 | undefined;
  /** Read-only bounded positive-evidence mode; ordinary filter/sort state remains remembered. */
  upgrade?: boolean | undefined;
  q?: string | undefined;
  filter?: ListFilter | undefined;
  sort?: ListSort | undefined;
  order?: ListOrder | undefined;
  /** FS010/MA048: canonical position hint for Movie/Series lists. */
  jumpLetter?: string | undefined;
  jumpDecade?: string | undefined;
}

/** Normalizes raw URL search params into the typed, defaulted view state (unknown values drop). */
export function parseListSearch(raw: Record<string, unknown>): ListSearch {
  const out: ListSearch = parseVideoLibraryFilters(raw);
  if (raw.upgrade === true || raw.upgrade === "1" || raw.upgrade === 1) out.upgrade = true;
  if (raw.recentUpgraded === true || raw.recentUpgraded === "1" || raw.recentUpgraded === 1) {
    out.recentUpgraded = true;
    if (raw.upgradeDays === 30 || raw.upgradeDays === "30") out.upgradeDays = 30;
  }
  if (typeof raw.q === "string" && raw.q.trim()) out.q = raw.q.trim().slice(0, 200);
  if (typeof raw.filter === "string" && (LIST_FILTERS as readonly string[]).includes(raw.filter))
    out.filter = raw.filter as ListFilter;
  if (typeof raw.sort === "string" && (LIST_SORTS as readonly string[]).includes(raw.sort))
    out.sort = raw.sort as ListSort;
  if (raw.order === "asc" || raw.order === "desc") out.order = raw.order;
  const jumpInput = Object.fromEntries(Object.entries(raw).filter(([key, value]) => !(key === "jumpLetter" || key === "jumpDecade") || value !== undefined));
  const jump = parseVideoLibraryJump(jumpInput);
  if (jump?.kind === "letter") out.jumpLetter = jump.token;
  if (jump?.kind === "decade") out.jumpDecade = jump.token;
  return out;
}


/** Exact current-public schema; unknown keys and unnormalized selector values are never retained. */
export function isCanonicalPublicVideoListParams(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 8000) return false;
  const params = new URLSearchParams(value);
  const allowed = new Set(["q", "filter", "sort", "order", "genre", "decade", "year", "subtitle", "rootFolderId", "representationProfileId", "jumpLetter", "jumpDecade", "publicOnly", "includeFacets", "includeJumpIndex"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) return false;
  if (params.get("publicOnly") !== "1" || (params.has("includeFacets") && params.get("includeFacets") !== "1")) return false;
  const parsed = parseListSearch(Object.fromEntries(params));
  const canonical = libraryListParams(parsed);
  const jump = parsed.jumpLetter ? { kind: "letter" as const, token: parsed.jumpLetter as LetterJumpToken } : parsed.jumpDecade ? { kind: "decade" as const, token: parsed.jumpDecade as DecadeJumpToken } : undefined;
  for (const [key, value] of serializeVideoLibraryJump(jump)) canonical.set(key, value);
  canonical.set("publicOnly", "1");
  if (params.has("includeFacets")) canonical.set("includeFacets", "1");
  if (params.has("includeJumpIndex")) canonical.set("includeJumpIndex", "1");
  return canonical.toString() === value;
}
