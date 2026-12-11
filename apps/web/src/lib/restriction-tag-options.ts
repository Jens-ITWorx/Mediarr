export interface RestrictionTagOption { id: number; label: string; titleCount: number | null }
export interface RestrictionTagOptions { tags: RestrictionTagOption[]; tagsTruncated: boolean }

/** Counts absent on an older server stay unknown, never become invented zero-title usage. */
export function parseRestrictionTagOptions(value: unknown): RestrictionTagOptions | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const snapshot = value as Record<string, unknown>;
  if (!Array.isArray(snapshot.tags) || snapshot.tags.length > 1000 || typeof snapshot.tagsTruncated !== "boolean") return null;
  const tags: RestrictionTagOption[] = [], seen = new Set<number>();
  for (const row of snapshot.tags) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    const tag = row as Record<string, unknown>;
    if (!Number.isSafeInteger(tag.id) || (tag.id as number) <= 0 || seen.has(tag.id as number) || typeof tag.label !== "string" || !tag.label.trim() ||
      !(tag.titleCount === undefined || tag.titleCount === null || (Number.isSafeInteger(tag.titleCount) && (tag.titleCount as number) >= 0))) return null;
    seen.add(tag.id as number); tags.push({ id: tag.id as number, label: tag.label, titleCount: tag.titleCount == null ? null : tag.titleCount as number });
  }
  return { tags, tagsTruncated: snapshot.tagsTruncated };
}

const searchKey = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase().trim();
export function filterRestrictionTags(tags: readonly RestrictionTagOption[], query: string): RestrictionTagOption[] {
  const key = searchKey(query);
  return tags.filter(tag => searchKey(tag.label).includes(key));
}

/** Only a genuine selected catalog entry can be submitted; preserve unknown draft IDs separately. */
export function selectedRestrictionTag(tags: readonly RestrictionTagOption[] | undefined, scopeId: string): RestrictionTagOption | undefined {
  return tags?.find(tag => String(tag.id) === scopeId);
}
