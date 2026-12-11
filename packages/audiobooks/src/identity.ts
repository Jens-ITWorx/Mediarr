/**
 * Audiobook identity is Mediarr-owned. ISBN, Audible/audiobook ASIN, Amazon book ASIN and provider
 * ids are ALIASES / evidence on the identity graph, never the primary key — and an audiobook ASIN is
 * distinct from an ordinary Amazon/book identifier, so each is preserved with its provider + type
 * provenance rather than collapsed. Manual metadata locks always win over provider evidence.
 */

export type AudiobookIdType =
  | "isbn"
  | "audible-asin" // audiobook ASIN — NOT the same as the ebook/print ASIN
  | "amazon-asin"
  | "openlibrary-work"
  | "openlibrary-edition"
  | "goodreads"
  | "google-books";

export interface AudiobookIdentifier {
  type: AudiobookIdType;
  value: string;
  provider: string; // where this evidence came from (openlibrary, audible, manual, embedded, ...)
}

const NAMESPACE: Record<AudiobookIdType, string> = {
  isbn: "isbn",
  "audible-asin": "audible.asin",
  "amazon-asin": "amazon.asin",
  "openlibrary-work": "openlibrary.work",
  "openlibrary-edition": "openlibrary.edition",
  goodreads: "goodreads.id",
  "google-books": "googlebooks.volume",
};

export function namespaceFor(type: AudiobookIdType): string {
  return NAMESPACE[type];
}

/** Distinct identity-graph aliases (namespace+value+provider provenance), de-duplicated. */
export function aliasesFromIdentifiers(ids: AudiobookIdentifier[]): { provider: string; namespace: string; value: string }[] {
  const seen = new Set<string>();
  const out: { provider: string; namespace: string; value: string }[] = [];
  for (const id of ids) {
    if (!id.value) continue;
    const namespace = namespaceFor(id.type);
    const key = `${namespace}:${id.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: id.provider, namespace, value: id.value });
  }
  return out;
}

/** Fields a user can lock against provider overwrite. */
export type LockableField = "title" | "subtitle" | "narrators" | "language" | "abridged" | "publisher" | "publicationDate" | "isbn" | "seriesName" | "seriesPosition";

export function isFieldLocked(locks: string[], field: LockableField): boolean {
  return locks.includes(field);
}

/**
 * Merges provider evidence into current values WITHOUT overwriting manually locked fields. Returns
 * the merged object plus which incoming fields were rejected because they were locked.
 */
export function mergeRespectingLocks<T extends Record<string, unknown>>(
  current: T,
  incoming: Partial<T>,
  locks: string[]
): { merged: T; rejected: string[] } {
  const merged = { ...current };
  const rejected: string[] = [];
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (locks.includes(key)) {
      rejected.push(key);
      continue;
    }
    (merged as Record<string, unknown>)[key] = value;
  }
  return { merged, rejected };
}
