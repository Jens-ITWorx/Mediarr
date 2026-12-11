/**
 * VI052: an artist's releases as rows per release type. Albums first, then EPs and singles, any
 * other type after them; live recordings and compilations last and folded by default, so the core
 * of a discography is on top. Order inside a section is the caller's (its size or date sort).
 */
export type ReleaseSectionKey = "album" | "ep" | "single" | "other" | "live" | "compilation";

const ORDER: ReleaseSectionKey[] = ["album", "ep", "single", "other", "live", "compilation"];
const FOLDED: ReadonlySet<ReleaseSectionKey> = new Set(["live", "compilation"]);

export function releaseSectionKey(albumType: string | null | undefined): ReleaseSectionKey {
  const type = (albumType ?? "").trim().toLowerCase();
  if (type === "album" || type === "ep" || type === "single" || type === "live" || type === "compilation")
    return type;
  return "other";
}

export interface ReleaseSection<T> {
  key: ReleaseSectionKey;
  items: T[];
  /** folded until the operator opens it */
  foldable: boolean;
}

export function artistReleaseSections<T extends { albumType: string }>(
  albums: readonly T[]
): ReleaseSection<T>[] {
  const buckets = new Map<ReleaseSectionKey, T[]>();
  for (const album of albums) {
    const key = releaseSectionKey(album.albumType);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(album);
    else buckets.set(key, [album]);
  }
  const sections = ORDER.filter((key) => buckets.has(key)).map((key) => ({
    key,
    items: buckets.get(key)!,
    foldable: FOLDED.has(key),
  }));
  // a discography of only live records or compilations shows them: there is nothing to put first
  return sections.every((section) => section.foldable)
    ? sections.map((section) => ({ ...section, foldable: false }))
    : sections;
}

/** A section's heading key in the i18n catalog. */
export const releaseSectionLabelKey = (key: ReleaseSectionKey) => `artistSections.${key}` as const;
