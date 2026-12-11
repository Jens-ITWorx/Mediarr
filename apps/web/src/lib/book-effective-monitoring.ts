/**
 * OM030 — author, work and edition monitoring as one sentence with its cause: whether the book is
 * searched, and if not, which level stops it, so the operator jumps to that panel instead of
 * reading three of them. Null when the levels are not known consistently (nothing is guessed).
 */
export type BookMonitoringCause = "author" | "work" | "editions";

export interface BookEffectiveMonitoring {
  searched: boolean;
  /** the level that stops searching; null when it is searched */
  cause: BookMonitoringCause | null;
}

export function bookEffectiveMonitoring(
  work: { stored: boolean; authorStored: boolean } | null,
  ebookEditions: readonly { monitored: boolean }[]
): BookEffectiveMonitoring | null {
  if (!work) return null;
  if (!work.authorStored) return { searched: false, cause: "author" };
  if (!work.stored) return { searched: false, cause: "work" };
  if (ebookEditions.length > 0 && !ebookEditions.some((edition) => edition.monitored))
    return { searched: false, cause: "editions" };
  return { searched: true, cause: null };
}

/** The panel heading each cause links to on the book page. */
export const BOOK_MONITORING_ANCHOR: Record<BookMonitoringCause, string> = {
  author: "book-author-monitoring-title",
  work: "book-work-monitoring-title",
  editions: "book-edition-monitoring-title",
};
