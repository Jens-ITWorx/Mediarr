/**
 * MA125: on a phone an artist's albums can be a grid of two covers instead of a wide table. The
 * table (with every action) stays one tap away; tapping a cover opens that album's tracks in it.
 * The choice is remembered per device. The default stays the table so every existing phone flow
 * (and its acceptance evidence) keeps its actions in view until the person picks covers.
 */
export type ArtistAlbumPhoneView = "covers" | "table";
export const DEFAULT_ARTIST_ALBUM_PHONE_VIEW: ArtistAlbumPhoneView = "table";
const KEY = "mediarr.music.artist-albums.phone-view";

/** The caption under a cover: year and how many tracks have a file ("2019 · 10/12"). */
export function albumCoverSubtitle(album: { releaseYear: number | null; trackCount: number; fileCount: number }): string {
  const parts: string[] = [];
  if (album.releaseYear) parts.push(String(album.releaseYear));
  if (album.trackCount > 0) parts.push(`${Math.min(album.fileCount, album.trackCount)}/${album.trackCount}`);
  return parts.join(" · ");
}

/** Class names for the covers grid and the table wrapper; at `sm` and up the table always shows. */
export function albumPhoneViewClasses(view: ArtistAlbumPhoneView): { covers: string; table: string } {
  return view === "covers"
    ? { covers: "grid grid-cols-2 gap-3 sm:hidden", table: "hidden sm:block" }
    : { covers: "hidden", table: "block" };
}

export function readArtistAlbumPhoneView(storage: Pick<Storage, "getItem"> | undefined): ArtistAlbumPhoneView {
  try {
    const value = storage?.getItem(KEY);
    return value === "covers" || value === "table" ? value : DEFAULT_ARTIST_ALBUM_PHONE_VIEW;
  } catch {
    return DEFAULT_ARTIST_ALBUM_PHONE_VIEW;
  }
}

export function writeArtistAlbumPhoneView(storage: Pick<Storage, "setItem"> | undefined, view: ArtistAlbumPhoneView): void {
  try {
    storage?.setItem(KEY, view);
  } catch {
    /* this visit keeps the choice */
  }
}

/** The browser's storage, or undefined where it is blocked or absent. */
export function albumViewStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}
