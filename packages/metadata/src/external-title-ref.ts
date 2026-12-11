/**
 * FS054 — a pasted IMDb, TMDB or TVDB link or id in the add-title search box. Recognised forms:
 *   tt0133093 · https://www.imdb.com/title/tt0133093/ · https://m.imdb.com/title/tt0133093
 *   https://www.themoviedb.org/movie/603-the-matrix · https://www.themoviedb.org/tv/1399
 *   tmdb:603 · tmdb 603 · tvdb:81189 · https://thetvdb.com/?tab=series&id=81189
 * Anything else (including a plain title that happens to contain digits) is not a reference.
 */
export type ExternalTitleRef =
  | { provider: "imdb"; id: string }
  | { provider: "tmdb"; id: string; kind: "movie" | "tv" | null }
  | { provider: "tvdb"; id: string };

const NUMERIC_ID = /^[1-9][0-9]{0,11}$/;

export function parseExternalTitleRef(input: string): ExternalTitleRef | null {
  const text = input.trim();
  if (!text || text.length > 500 || /\s/.test(text.replace(/^(tmdb|tvdb)\s+/i, ""))) return null;
  const imdb = /^(?:https?:\/\/(?:www\.|m\.)?imdb\.com\/title\/)?(tt[0-9]{7,10})(?:[/?#].*)?$/i.exec(text);
  if (imdb) return { provider: "imdb", id: imdb[1]!.toLowerCase() };
  const tmdbUrl = /^https?:\/\/(?:www\.)?themoviedb\.org\/(movie|tv)\/([1-9][0-9]{0,11})(?:[-/?#].*)?$/i.exec(text);
  if (tmdbUrl) return { provider: "tmdb", id: tmdbUrl[2]!, kind: tmdbUrl[1]!.toLowerCase() as "movie" | "tv" };
  const prefixed = /^(tmdb|tvdb)[:\s]+([0-9]+)$/i.exec(text);
  if (prefixed && NUMERIC_ID.test(prefixed[2]!))
    return prefixed[1]!.toLowerCase() === "tmdb"
      ? { provider: "tmdb", id: prefixed[2]!, kind: null }
      : { provider: "tvdb", id: prefixed[2]! };
  const tvdbUrl = /^https?:\/\/(?:www\.)?thetvdb\.com\/.*[?&]id=([1-9][0-9]{0,11})(?:[&#].*)?$/i.exec(text);
  if (tvdbUrl) return { provider: "tvdb", id: tvdbUrl[1]! };
  return null;
}
