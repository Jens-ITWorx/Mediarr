import { pastedTitleLink } from "./paste-link.js";

/**
 * FE114 / FS062: a pasted list of titles or IMDb/TMDB/TVDB links becomes lookups through the
 * existing library search; confident matches are pre-selected, unsure ones wait for the operator,
 * and the adds go one by one through the normal guarded add route. Nothing is added unasked.
 */
export const BULK_PASTE_MAX = 50;

export interface BulkEntry {
  line: string;
  /** what the library search is asked: an id ("tt…", "tmdb:…") or a title */
  query: string;
  year: number | null;
  byId: boolean;
}

export function parseBulkList(text: string): BulkEntry[] {
  const seen = new Set<string>();
  const entries: BulkEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[-*•]|\d{1,3}[.)])\s+/, "").trim();
    if (!line || line.length > 300) continue;
    const link = /https?:\/\/\S+/i.exec(line)?.[0];
    const id = (link ? pastedTitleLink(link) : null) ?? (/^(tt\d{6,10}|(?:tmdb|tvdb):\d{1,10})$/i.exec(line)?.[1]?.toLowerCase() ?? null);
    let entry: BulkEntry;
    if (id) entry = { line, query: id, year: null, byId: true };
    else {
      const match = /^(.*?)[\s,.-]*[([]?((?:19|20)\d{2})[)\]]?$/.exec(line);
      const title = (match && match[1]!.trim().length >= 1 ? match[1]! : line).trim();
      const year = match && match[1]!.trim() ? Number(match[2]) : null;
      if (title.length < 2) continue;
      entry = { line, query: title, year, byId: false };
    }
    const key = `${entry.query.toLowerCase()}|${entry.year ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
    if (entries.length >= BULK_PASTE_MAX) break;
  }
  return entries;
}

export interface BulkHit {
  tmdbId: string;
  title: string;
  year: number | null;
  libraryId: string | null;
}

export type BulkMatch =
  | { state: "confident"; hit: BulkHit; candidates: BulkHit[] }
  | { state: "unsure"; candidates: BulkHit[] }
  | { state: "inLibrary"; hit: BulkHit }
  | { state: "notFound" };

const fold = (value: string) =>
  value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Confident: an id lookup with one answer, or exactly one result whose title matches (and whose
 * year matches when a year was given). Anything else is unsure and shows up to three candidates.
 */
export function classifyBulkMatch(entry: BulkEntry, hits: readonly BulkHit[], matchedById: boolean): BulkMatch {
  if (hits.length === 0) return { state: "notFound" };
  const candidates = hits.slice(0, 3);
  const exact = hits.filter((hit) => fold(hit.title) === fold(entry.query) && (entry.year === null || hit.year === entry.year));
  const pick = entry.byId && matchedById && hits.length === 1 ? hits[0]! : exact.length === 1 ? exact[0]! : null;
  if (pick?.libraryId) return { state: "inLibrary", hit: pick };
  if (pick) return { state: "confident", hit: pick, candidates };
  return { state: "unsure", candidates };
}

/** The add request body for one chosen hit (normal defaults; the server fills profile and root). */
export function bulkAddBody(domain: "movie" | "series", hit: BulkHit): Record<string, unknown> {
  return {
    title: hit.title,
    ...(hit.year !== null ? { year: hit.year } : {}),
    tmdbId: hit.tmdbId,
    monitored: true,
    ...(domain === "series" ? { monitorMode: "all" } : {}),
  };
}
