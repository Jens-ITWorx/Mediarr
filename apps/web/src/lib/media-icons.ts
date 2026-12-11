/**
 * One icon per media kind (VI120), the same glyphs the sidebar uses, so a movie, a series or an
 * audiobook is recognised the same way in transfer rows, search results and empty states.
 */
export const MEDIA_KIND_ICONS: Record<string, string> = {
  movie: "movie",
  series: "tv",
  season: "tv",
  episode: "tv",
  music: "music_note",
  artist: "music_note",
  album: "music_note",
  track: "music_note",
  game: "sports_esports",
  book: "menu_book",
  audiobook: "headphones",
  comic: "auto_stories",
  podcast: "podcasts",
  periodical: "newspaper",
  creator: "video_library",
  collection: "collections_bookmark",
};

const FALLBACK_ICON = "perm_media";

/** The icon for a resource reference such as `movie:<id>` or `audiobook-edition:<id>`. */
export function mediaKindIcon(resourceRef: string | null | undefined): string {
  if (!resourceRef) return FALLBACK_ICON;
  const kind = resourceRef.split(":", 1)[0]?.toLowerCase() ?? "";
  if (MEDIA_KIND_ICONS[kind]) return MEDIA_KIND_ICONS[kind]!;
  const family = Object.keys(MEDIA_KIND_ICONS).find((name) => kind.startsWith(`${name}-`));
  return family ? MEDIA_KIND_ICONS[family]! : FALLBACK_ICON;
}
