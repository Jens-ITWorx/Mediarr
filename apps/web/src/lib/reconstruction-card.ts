/**
 * OP114 — the reconstruction preview as a recognisable card: poster, title, year, version and
 * target root. Everything here is derived from what the server preview and the already loaded
 * representation profiles say; nothing is guessed. A poster comes only from the existing TMDB
 * title lookup keyed on a provider alias the preview itself carries.
 */
export interface ReconstructionAlias {
  provider: string;
  namespace: "movie" | "series";
  value: string;
}

export interface PosterLookup {
  domain: "movie" | "series";
  query: string;
}

const NUMERIC = /^[1-9][0-9]{0,11}$/;
const IMDB = /^tt[0-9]{7,10}$/i;

/** The single alias the TMDB lookup can resolve exactly (TMDB first, then IMDb, then TVDB). */
export function reconstructionPosterLookup(
  aliases: readonly ReconstructionAlias[],
  domain: "movie" | "series"
): PosterLookup | null {
  const usable = aliases.filter((alias) => alias.namespace === domain);
  const tmdb = usable.find((a) => a.provider.toLowerCase() === "tmdb" && NUMERIC.test(a.value));
  if (tmdb) return { domain, query: `tmdb:${tmdb.value}` };
  const imdb = usable.find((a) => a.provider.toLowerCase() === "imdb" && IMDB.test(a.value));
  if (imdb) return { domain, query: imdb.value.toLowerCase() };
  const tvdb = usable.find((a) => a.provider.toLowerCase() === "tvdb" && NUMERIC.test(a.value));
  if (tvdb) return { domain, query: `tvdb:${tvdb.value}` };
  return null;
}

/** The poster URL of the lookup hit, only when it is the exact title (one hit). */
export function reconstructionPosterUrl(
  response: { results?: Array<{ posterUrl?: string | null }> } | null | undefined
): string | null {
  const results = response?.results ?? [];
  if (results.length !== 1) return null;
  const url = results[0]?.posterUrl;
  return typeof url === "string" && url.length > 0 ? url : null;
}

export interface CardSlot {
  key: string;
  label: string;
}

/** The version's human label from the reviewed profile; the raw key only as honest fallback. */
export function reconstructionVersionLabel(
  slots: readonly CardSlot[] | null | undefined,
  slotKey: string
): string {
  const label = slots?.find((slot) => slot.key === slotKey)?.label?.trim();
  return label || slotKey;
}

/** The target root path for the reviewed root folder id; null when that root is not listed. */
export function reconstructionTargetRoot(
  roots: ReadonlyArray<{ id: string; path: string }> | null | undefined,
  rootFolderId: string
): string | null {
  return roots?.find((root) => root.id === rootFolderId)?.path ?? null;
}
