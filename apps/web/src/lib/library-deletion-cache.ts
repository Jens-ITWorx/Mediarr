export type LibraryDeletionKind =
  | "movie"
  | "series"
  | "creator-media"
  | "comic-issue"
  | "album"
  | "book"
  | "audiobook-edition"
  | "game";

/** The detail query each kind's own page reads (the comic issue and album live on a parent page). */
function detailKey(kind: LibraryDeletionKind, id: string): readonly unknown[] | null {
  switch (kind) {
    case "movie":
      return ["movie", id];
    case "series":
      return ["series", id];
    case "book":
      return ["books", "work", id];
    case "audiobook-edition":
      return ["audiobook", id];
    case "game":
      return ["game", id];
    case "creator-media":
      return ["creator-media", id];
    case "comic-issue":
    case "album":
      return null;
  }
}

/** The list (and parent page) prefixes that can still show the entry. */
const LIST_PREFIXES: Record<LibraryDeletionKind, readonly (readonly unknown[])[]> = {
  movie: [["movies"]],
  series: [["series"]],
  book: [["books"]],
  "audiobook-edition": [["audiobooks"]],
  game: [["games"]],
  "creator-media": [["creators"], ["creator-source-items"]],
  "comic-issue": [["comics"]],
  album: [["music"], ["artist"]],
};

/**
 * Every query that can still show an entry after a deletion: the caller's page key, the key the
 * entry's own detail page reads and the library lists (which otherwise keep a removed title for
 * up to their stale time). Duplicates are dropped.
 */
export function libraryDeletionCacheKeys(
  kind: LibraryDeletionKind,
  id: string,
  pageKey?: readonly unknown[]
): (readonly unknown[])[] {
  const keys = [pageKey, detailKey(kind, id), ...LIST_PREFIXES[kind]].filter(
    (key): key is readonly unknown[] => Array.isArray(key)
  );
  const seen = new Set<string>();
  return keys.filter((key) => {
    const text = JSON.stringify(key);
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}
