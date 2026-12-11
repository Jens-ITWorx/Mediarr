/**
 * SN097: the media types an account sees in the menu, search and Start, chosen per account by an
 * administrator (separate from the Adult permission). Presentation only: the server does not
 * restrict reads by it, and the UI says so where it is chosen. `null` = every media type.
 */
export const ACCOUNT_MEDIA_TYPES = [
  "movies",
  "series",
  "music",
  "games",
  "books",
  "audiobooks",
  "comics",
  "podcasts",
  "periodicals",
  "creators",
] as const;
export type AccountMediaType = (typeof ACCOUNT_MEDIA_TYPES)[number];

/** Library navigation paths and the media type they belong to; other paths are not media pages. */
const NAV_MEDIA_TYPE: Record<string, AccountMediaType> = {
  "/movies": "movies",
  "/series": "series",
  "/music": "music",
  "/games": "games",
  "/books": "books",
  "/audiobooks": "audiobooks",
  "/comics": "comics",
  "/podcasts": "podcasts",
  "/periodicals": "periodicals",
  "/creators": "creators",
};

/** The palette's library domains and their media type (unlisted domains always stay). */
const DOMAIN_MEDIA_TYPE: Record<string, AccountMediaType> = {
  movie: "movies",
  series: "series",
  episode: "series",
  artist: "music",
  album: "music",
  music: "music",
  game: "games",
  book: "books",
  author: "books",
  audiobook: "audiobooks",
  comic: "comics",
  podcast: "podcasts",
  periodical: "periodicals",
  creator: "creators",
};

/** A stored value, read defensively: unknown entries drop, an empty or invalid list means all. */
export function accountMediaTypes(raw: unknown): AccountMediaType[] | null {
  if (!Array.isArray(raw)) return null;
  const known = raw.filter((value): value is AccountMediaType => (ACCOUNT_MEDIA_TYPES as readonly string[]).includes(value as string));
  return known.length > 0 ? [...new Set(known)] : null;
}

export function navAllowedForMediaTypes(to: string, types: readonly AccountMediaType[] | null): boolean {
  const type = NAV_MEDIA_TYPE[to];
  return !types || !type || types.includes(type);
}

export function domainAllowedForMediaTypes(domain: string, types: readonly AccountMediaType[] | null): boolean {
  const type = DOMAIN_MEDIA_TYPE[domain];
  return !types || !type || types.includes(type);
}

/** The value to save: every type checked is stored as "all" (null). */
export function mediaTypesToSave(selected: readonly AccountMediaType[]): AccountMediaType[] | null {
  const unique = ACCOUNT_MEDIA_TYPES.filter((type) => selected.includes(type));
  return unique.length === ACCOUNT_MEDIA_TYPES.length ? null : unique;
}
