/**
 * VI108: one set of line illustrations for empty states, one per media kind. A page that does not
 * say which kind it shows gets the illustration of the library it lives under; anything else
 * (settings, operations) gets none, because a film reel on an empty rules list would be decoration
 * pretending to be information.
 */
export type IllustrationKind =
  | "movie"
  | "series"
  | "music"
  | "book"
  | "audiobook"
  | "comic"
  | "podcast"
  | "game";

const PATH_KINDS: readonly (readonly [string, IllustrationKind])[] = [
  ["/movies", "movie"],
  ["/movie", "movie"],
  ["/series", "series"],
  ["/music", "music"],
  ["/books", "book"],
  ["/audiobooks", "audiobook"],
  ["/comics", "comic"],
  ["/periodicals", "comic"],
  ["/podcasts", "podcast"],
  ["/games", "game"],
];

export function illustrationKindForPath(pathname: string | null | undefined): IllustrationKind | null {
  if (!pathname) return null;
  const path = pathname.toLowerCase();
  for (const [prefix, kind] of PATH_KINDS) {
    if (path === prefix || path.startsWith(`${prefix}/`)) return kind;
  }
  return null;
}
