/**
 * SN031: a pasted IMDb, TMDB or TVDB link (Ctrl+V anywhere outside a field) becomes the id the
 * library search understands ("tt1160419", "tmdb:438631", "tvdb:371980"), so the palette opens on
 * that title. Anything else is not a title link and is left alone.
 */
export function pastedTitleLink(text: string): string | null {
  const raw = text.trim();
  if (!raw || raw.length > 500 || /\s/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, "");
  if (host === "imdb.com") {
    const id = /\/title\/(tt\d{6,10})\b/i.exec(url.pathname);
    return id ? id[1]!.toLowerCase() : null;
  }
  if (host === "themoviedb.org") {
    const id = /^\/(?:movie|tv)\/(\d{1,10})(?:-|\/|$)/.exec(url.pathname);
    return id ? `tmdb:${id[1]}` : null;
  }
  if (host === "thetvdb.com") {
    const byQuery = url.searchParams.get("id");
    if (byQuery && /^\d{1,10}$/.test(byQuery)) return `tvdb:${byQuery}`;
    const byPath = /^\/(?:series|dereferrer\/series)\/(\d{1,10})(?:\/|$)/.exec(url.pathname);
    return byPath ? `tvdb:${byPath[1]}` : null;
  }
  return null;
}

/** The first http(s) link inside shared text ("Dune https://imdb.com/title/tt1160419/"). */
function firstLink(text: string): string | null {
  return /https?:\/\/\S+/i.exec(text)?.[0] ?? null;
}

/** "https://letterboxd.com/film/dune-2021/" → "dune 2021"; anything else → null. */
function letterboxdTitle(link: string): string | null {
  try {
    const url = new URL(link);
    if (url.hostname.toLowerCase().replace(/^(www|m)\./, "") !== "letterboxd.com") return null;
    const slug = /^\/film\/([a-z0-9-]{1,120})\/?/i.exec(url.pathname)?.[1];
    return slug ? slug.replace(/-/g, " ").trim() : null;
  } catch {
    return null;
  }
}

/**
 * MA002 / FE039: a MusicBrainz link becomes the "mbid:" id the library search resolves; a
 * Goodreads book link becomes the words of its slug ("/book/show/44767458-dune" → "dune").
 * Spotify and YouTube links carry no id Mediarr can look up, so those fall back to the shared title.
 */
function musicBrainzId(link: string): string | null {
  try {
    const url = new URL(link);
    if (url.hostname.toLowerCase().replace(/^(www|beta)\./, "") !== "musicbrainz.org") return null;
    const id = /^\/(?:artist|release-group|release|recording)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(url.pathname)?.[1];
    return id ? `mbid:${id.toLowerCase()}` : null;
  } catch {
    return null;
  }
}

function goodreadsTitle(link: string): string | null {
  try {
    const url = new URL(link);
    if (url.hostname.toLowerCase().replace(/^(www|m)\./, "") !== "goodreads.com") return null;
    const slug = /^\/book\/show\/\d{1,12}[-.]([a-z0-9_.-]{1,160})\/?$/i.exec(url.pathname)?.[1];
    return slug ? slug.replace(/[-_.]+/g, " ").trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * SN121: what a title shared to the installed app from IMDb, Letterboxd or the browser searches
 * for. A known title link becomes its id or slug; otherwise the shared title or text, without the
 * site name the sharing app appends. Null when nothing usable was shared. Bounded to 200 chars.
 */
export const SHARE_PARAMS = ["title", "text", "url"] as const;

export function sharedTitleQuery(pathname: string, search: string): string | null {
  // the manifest's share_target posts to Start ("/") with these three parameters
  if (pathname !== "/") return null;
  const params = new URLSearchParams(search);
  const title = params.get("title")?.trim() ?? "";
  const text = params.get("text")?.trim() ?? "";
  const link = params.get("url")?.trim() || firstLink(text) || firstLink(title);
  if (link) {
    const id = pastedTitleLink(link) ?? letterboxdTitle(link) ?? musicBrainzId(link) ?? goodreadsTitle(link);
    if (id) return id.slice(0, 200);
  }
  const words = (title || text.replace(/https?:\/\/\S+/gi, ""))
    .replace(/\s+[-–|·]\s+(IMDb|Letterboxd|TMDB|The Movie Database.*|TheTVDB.*|YouTube|YouTube Music|Spotify|Goodreads|MusicBrainz)$/i, "")
    .replace(/\s+(?:-\s+)?(?:song|album|single|EP|podcast) by .+$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return words ? words.slice(0, 200) : null;
}

/** Only a paste outside anything that takes text opens the palette. */
export function pasteOpensPalette(target: { closest(selector: string): unknown } | null): boolean {
  return !target || target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']") === null;
}