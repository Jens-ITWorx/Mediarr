/**
 * Which acquisition job a re-Hunt runs for a resource (audit 2026-12-24, finding 4).
 *
 * The automatic re-hunt sweep and the manual "re-Hunt now" route use the same mapping, so an
 * automatic attempt is exactly the job an operator would start: books search by format through
 * `books.acquire`, every other kind that `acquire.search` can search goes there. A kind without an
 * automatic search returns null and stays due.
 */

/** Kinds `acquire.search` resolves through its domain item registry. */
const SEARCHABLE_KINDS = new Set([
  "movie",
  "episode",
  "season",
  "audiobook-edition",
  "comic-issue",
  "comic-volume",
]);
const ADULT_KINDS = new Set(["adult-scene", "adult-movie"]);
const BOOK_KINDS = new Set(["book-work", "book-edition"]);

export interface RehuntDispatch {
  type: "acquire.search" | "books.acquire";
  payload: Record<string, unknown>;
  /** an adult item: the caller keeps it out of shared correlations */
  adult: boolean;
}

export function rehuntDispatchFor(
  resourceRef: string,
  representation: string | null | undefined,
  adultEnabled: boolean
): RehuntDispatch | null {
  const separator = resourceRef.indexOf(":");
  if (separator <= 0 || separator === resourceRef.length - 1) return null;
  const kind = resourceRef.slice(0, separator);
  if (BOOK_KINDS.has(kind))
    return { type: "books.acquire", payload: { resourceRef, format: representation || "epub" }, adult: false };
  const adult = ADULT_KINDS.has(kind);
  if (adult && !adultEnabled) return null;
  if (!adult && !SEARCHABLE_KINDS.has(kind)) return null;
  return {
    type: "acquire.search",
    payload: { resourceRef, ...(representation ? { representationSlot: representation } : {}) },
    adult,
  };
}
