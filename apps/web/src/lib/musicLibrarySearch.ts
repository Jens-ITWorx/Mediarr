export const MUSIC_ALBUM_PAGE_SIZE = 100;
export interface MusicLibrarySearch {
  /** OM008: "new" is the New and upcoming tab of followed artists; OM016 "compilations". */
  tab?: "albums" | "new" | "compilations" | undefined;
  q?: string | undefined;
  monitored?: "monitored" | "unmonitored" | undefined;
  page?: number | undefined;
  /** OM014: "added" orders by arrival in the library. */
  sort?: "size" | "added" | undefined;
  order?: "asc" | "desc" | undefined;
  /** OM004: only albums with some but not all track files. */
  complete?: "incomplete" | undefined;
  /** OM010: only albums whose files mix audio formats. */
  quality?: "mixed" | undefined;
  /** OM022: decade start year of the decade chip (1970, 1980, ...). */
  decade?: number | undefined;
}
/** URL state is bounded before it can become a database offset. */
export function parseMusicLibrarySearch(raw: Record<string, unknown>): MusicLibrarySearch {
  const result: MusicLibrarySearch = {};
  if (raw.sort === "size" || raw.sort === "added") {
    result.sort = raw.sort;
    result.order = raw.order === "asc" ? "asc" : "desc";
  }
  if (raw.tab === "albums") result.tab = "albums";
  if (raw.tab === "new") result.tab = "new";
  if (raw.tab === "compilations") result.tab = "compilations";
  if (raw.complete === "incomplete") result.complete = "incomplete";
  if (raw.quality === "mixed") result.quality = "mixed";
  const decade = typeof raw.decade === "string" && /^\d{4}$/.test(raw.decade) ? Number(raw.decade) : raw.decade;
  if (typeof decade === "number" && Number.isSafeInteger(decade) && decade >= 1900 && decade <= 2090 && decade % 10 === 0)
    result.decade = decade;
  if (typeof raw.q === "string" && raw.q.trim()) result.q = raw.q.trim().slice(0, 200);
  if (raw.monitored === "monitored" || raw.monitored === "unmonitored")
    result.monitored = raw.monitored;
  const page = typeof raw.page === "string" && /^\d+$/.test(raw.page) ? Number(raw.page) : raw.page;
  if (
    typeof page === "number" &&
    Number.isSafeInteger(page) &&
    page > 1 &&
    page <= Math.floor(Number.MAX_SAFE_INTEGER / MUSIC_ALBUM_PAGE_SIZE)
  )
    result.page = page;
  return result;
}
/** OM014: one select drives both sort key and order. */
export type MusicSortChoice = "default" | "size-desc" | "size-asc" | "added-desc" | "added-asc";
export function musicSortChoice(search: MusicLibrarySearch): MusicSortChoice {
  if (!search.sort) return "default";
  return `${search.sort}-${search.order ?? "desc"}`;
}
export function musicSortPatch(choice: string): Pick<MusicLibrarySearch, "sort" | "order"> {
  const match = /^(size|added)-(asc|desc)$/.exec(choice);
  if (!match) return { sort: undefined, order: undefined };
  return { sort: match[1] as "size" | "added", order: match[2] as "asc" | "desc" };
}

/** OM014: newest/oldest-added comparison for client-sorted lists (artists); unknown last. */
export function compareAddedAt(a: string | null | undefined, b: string | null | undefined, order: "asc" | "desc"): number {
  const ta = a ? Date.parse(a) : Number.NaN;
  const tb = b ? Date.parse(b) : Number.NaN;
  const knownA = Number.isFinite(ta);
  const knownB = Number.isFinite(tb);
  if (!knownA || !knownB) return knownA ? -1 : knownB ? 1 : 0;
  return order === "asc" ? ta - tb : tb - ta;
}

export function musicAlbumParams(search: MusicLibrarySearch): URLSearchParams {
  const params = new URLSearchParams({
    limit: String(MUSIC_ALBUM_PAGE_SIZE),
    offset: String(((search.page ?? 1) - 1) * MUSIC_ALBUM_PAGE_SIZE),
  });
  if (search.q) params.set("q", search.q);
  if (search.sort) {
    params.set("sort", search.sort);
    params.set("order", search.order ?? "desc");
  }
  if (search.tab === "compilations") params.set("compilations", "only");
  if (search.monitored)
    params.set("monitored", search.monitored === "monitored" ? "true" : "false");
  if (search.complete) params.set("complete", search.complete);
  if (search.quality) params.set("quality", search.quality);
  if (search.decade !== undefined) params.set("decade", String(search.decade));
  return params;
}

/** OM022: the short chip label of a decade: 1970 -> "70s", 2000 -> "00s". */
export function decadeChipLabel(decade: number): string {
  return `${String(decade % 100).padStart(2, "0")}s`;
}
