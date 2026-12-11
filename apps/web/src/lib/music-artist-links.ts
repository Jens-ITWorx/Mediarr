/**
 * OM023: the MusicBrainz page of an artist, only for a well-formed MBID, so a stored value never
 * becomes an arbitrary link.
 */
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function musicBrainzArtistUrl(mbid: string | null | undefined): string | null {
  if (!mbid || !MBID.test(mbid.trim())) return null;
  return `https://musicbrainz.org/artist/${mbid.trim().toLowerCase()}`;
}

/**
 * VI054: every album the artist's page follows has all its tracks on disk. Needs at least one
 * followed album; an album with an unknown follow state or no tracks keeps the badge away.
 */
export function discographyComplete(
  albums: readonly { trackCount: number; fileCount: number; followed: boolean | null }[]
): boolean {
  if (albums.some((album) => album.followed === null)) return false;
  const followed = albums.filter((album) => album.followed === true);
  return followed.length > 0 && followed.every((album) => album.trackCount > 0 && album.fileCount >= album.trackCount);
}

/** Leading articles that library sorting moves to the end ("The Beatles" sorts as "Beatles, The"). */
const ARTICLES = ["The", "De", "Het", "Les", "La", "Le", "Los", "Las", "Die", "Der", "Das", "El"];

/**
 * OM024: a sort name that moves a leading article to the end. Null when the name has no leading
 * article or the result would equal the current sort name.
 */
export function suggestSortName(name: string, currentSortName: string | null): string | null {
  const trimmed = name.trim();
  const match = /^(\S+)\s+(.+)$/.exec(trimmed);
  if (!match) return null;
  const article = ARTICLES.find((candidate) => candidate.toLowerCase() === match[1]!.toLowerCase());
  if (!article) return null;
  const suggestion = `${match[2]}, ${match[1]}`;
  return suggestion === currentSortName ? null : suggestion;
}
