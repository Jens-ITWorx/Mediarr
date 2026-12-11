/**
 * SN036: a one-letter prefix narrows the command palette to one kind of result. "f dune" searches
 * only films, "s " series, "m " music, "b " books and "# " settings pages.
 */
export type PaletteScope = "movie" | "series" | "music" | "book" | "settings" | "private";

export interface PaletteQuery {
  scope: PaletteScope | null;
  text: string;
}

const PREFIXES: Record<string, PaletteScope> = { f: "movie", s: "series", m: "music", b: "book", p: "private" };

export function parsePaletteQuery(raw: string): PaletteQuery {
  const settings = /^#\s*(.*)$/s.exec(raw.trimStart());
  if (settings) return { scope: "settings", text: settings[1]!.trim() };
  const prefixed = /^([fsmbp]) (.*)$/is.exec(raw.trimStart());
  if (prefixed) return { scope: PREFIXES[prefixed[1]!.toLowerCase()]!, text: prefixed[2]!.trim() };
  return { scope: null, text: raw.trim() };
}

/** The `domains` filter the library search receives for a scope; null searches everything. */
export function paletteDomains(scope: PaletteScope | null): string | null {
  if (scope === "movie") return "movie";
  if (scope === "series") return "series";
  if (scope === "music") return "album";
  if (scope === "book") return "book,audiobook";
  return null;
}

/**
 * SN045: a private (Adult) entry appears only after the explicit "p " prefix, and only for a session
 * that is known to hold the Adult feature. Unknown is treated as not granted.
 */
export function palettePrivateAllowed(scope: PaletteScope | null, requires: "adult" | undefined, adult: boolean | undefined): boolean {
  if (!requires) return scope !== "private";
  return scope === "private" && adult === true;
}

/** Navigation entries a scope keeps: settings keeps configuration pages, a media kind keeps none. */
export function paletteKeepsNav(scope: PaletteScope | null, to: string): boolean {
  if (scope === "private") return true;
  if (scope === null) return true;
  if (scope !== "settings") return false;
  return /^\/(settings|indexers|import-lists|integrations|storage|studio|policy|security|system|operations|extensions)\b/.test(to);
}

/** The palette's library search runs for a query of at least two characters, never for settings. */
export function paletteSearchesLibrary(query: PaletteQuery): boolean {
  return query.scope !== "settings" && query.scope !== "private" && query.text.length >= 2;
}

/** Library pages whose own filter reads `?q=` (and offers Add when nothing matches). */
const PAGE_FILTERS: Record<string, "movie" | "series"> = { "/movies": "movie", "/series": "series" };

/**
 * SN041: on a library page with its own filter, the palette's first option searches that page
 * ("Search "dune" in Movies") instead of the whole app. Null elsewhere or for an empty query.
 */
export function pageFilterTarget(pathname: string, text: string): { to: string; scope: "movie" | "series" } | null {
  const scope = PAGE_FILTERS[pathname.replace(/\/+$/, "") || "/"];
  const term = text.trim();
  if (!scope || !term) return null;
  return { to: `${pathname.replace(/\/+$/, "")}?q=${encodeURIComponent(term.slice(0, 200))}`, scope };
}

/**
 * SN042: where a search with no result can go next: the film and series lists, filtered on the
 * term, offer "Search to add" for a title that is not in the library yet.
 */
export function noResultTargets(text: string): { to: string; scope: "movie" | "series" }[] {
  const term = text.trim().slice(0, 200);
  if (term.length < 2) return [];
  return [
    { to: `/movies?q=${encodeURIComponent(term)}`, scope: "movie" },
    { to: `/series?q=${encodeURIComponent(term)}`, scope: "series" },
  ];
}

/**
 * SN049: Alt+1 … Alt+9 picks the nth result. Reads the physical key, so keyboards whose digits
 * need Shift (AZERTY) work too. Returns the zero-based index, or null for any other key.
 */
export function quickPickIndex(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; code: string }): number | null {
  if (!event.altKey || event.ctrlKey || event.metaKey) return null;
  const match = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
  return match ? Number(match[1]) - 1 : null;
}

/**
 * SN038: a result is a real link. A plain click navigates in place; Ctrl/Cmd/Shift-click and the
 * middle button keep the browser's own "open in a new tab or window".
 */
export function opensInNewContext(event: { button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): boolean {
  return event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey;
}

/**
 * SN063: the words a lost address still carries, for the palette on the not-found page. The last
 * segment that reads as words wins ("/movies/blade-runner" → "blade runner"); ids and hashes do not.
 */
export function notFoundSearchTerm(pathname: string): string {
  const segments = pathname.split("/").filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
  for (let i = segments.length - 1; i >= 0; i--) {
    const words = segments[i]!.replace(/\.[a-z0-9]{1,5}$/i, "").replace(/[-_+.]+/g, " ").trim();
    const opaque = /^[0-9a-f]{8}(?:[ 0-9a-f]{4,})*$/i.test(words) || /^[\d ]+$/.test(words) || /^[a-z]+:\S+$/i.test(words);
    if (/\p{L}{2,}/u.test(words) && !opaque) return words.slice(0, 80);
  }
  return "";
}

/** SN052: the query a browser search engine hands over as `?palette=…`, or null when there is none. */
export function paletteParam(search: string): string | null {
  const value = new URLSearchParams(search).get("palette");
  const query = value?.trim().slice(0, 200) ?? "";
  return query ? query : null;
}

/** SN046: results come in three groups under a heading instead of a label on every row. */
export type PaletteGroup = "navigation" | "settings" | "library" | "tasks";

export function paletteGroup(kind: string): PaletteGroup {
  // SN055: the owner of a pasted file path is a place to go
  if (kind === "nav" || kind === "page" || kind === "owner") return "navigation";
  if (kind === "setting") return "settings";
  // SN043: recurring system tasks with their last run
  if (kind === "task") return "tasks";
  return "library";
}

/** The group heading to draw before each result (null when it continues the group above). */
export function groupHeadings(kinds: readonly string[]): (PaletteGroup | null)[] {
  return kinds.map((kind, index) => {
    const group = paletteGroup(kind);
    return index === 0 || paletteGroup(kinds[index - 1]!) !== group ? group : null;
  });
}

/** SN046: once you type, at most five pages are offered, so library hits come into view. */
export const PALETTE_NAV_LIMIT = 5;

/** SN039: the palette offers the last search again for this long after it closed. */
export const PALETTE_RECALL_MS = 5 * 60_000;

/** The remembered query to open the palette with, or an empty one once it is too old. */
export function recalledPaletteQuery(saved: { query: string; at: number } | null, now: number): string {
  if (!saved || !saved.query.trim()) return "";
  // SN045: a private search is never offered again as a recent query
  if (parsePaletteQuery(saved.query).scope === "private") return "";
  return now - saved.at <= PALETTE_RECALL_MS && now >= saved.at ? saved.query : "";
}

/**
 * VI116: the typed letters inside a result, so the eye finds why it matched. Case and accents are
 * ignored when looking; the original characters are kept. No match leaves the label whole.
 */
export function highlightMatch(label: string, needle: string): { text: string; hit: boolean }[] {
  const fold = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const query = fold(needle.trim());
  if (!query) return [{ text: label, hit: false }];
  // Folding can change length (decomposed accents); map folded positions back per character.
  const chars = [...label];
  const folded = chars.map((char) => fold(char));
  const haystack = folded.join("");
  const at = haystack.indexOf(query);
  if (at < 0) return [{ text: label, hit: false }];
  let position = 0;
  let start = -1;
  let end = -1;
  for (let i = 0; i < chars.length; i++) {
    if (start < 0 && position >= at) start = i;
    position += folded[i]!.length;
    if (start >= 0 && position >= at + query.length) {
      end = i + 1;
      break;
    }
  }
  if (start < 0 || end < 0) return [{ text: label, hit: false }];
  return [
    { text: chars.slice(0, start).join(""), hit: false },
    { text: chars.slice(start, end).join(""), hit: true },
    { text: chars.slice(end).join(""), hit: false },
  ].filter((part) => part.text.length > 0);
}
