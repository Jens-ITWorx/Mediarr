/**
 * OM048 — whether an audiobook is published to Audiobookshelf, from the latest publication outcome
 * Mediarr recorded. Without an enabled Audiobookshelf integration (or on an older server) there is
 * nothing to say, so the card shows nothing.
 */
export type AbsPublicationState = "published" | "skipped" | "notPublished";
export type AbsFilter = "all" | AbsPublicationState;

export function absPublicationState(
  absEnabled: boolean,
  publication: { state?: unknown } | null | undefined
): AbsPublicationState | null {
  if (!absEnabled || publication === undefined) return null;
  if (publication === null) return "notPublished";
  if (publication.state === "published") return "published";
  if (publication.state === "skipped") return "skipped";
  return null;
}

/** A work card with several editions: published when any edition is, else the most telling state. */
export function groupAbsState(states: readonly (AbsPublicationState | null)[]): AbsPublicationState | null {
  if (states.includes("published")) return "published";
  if (states.includes("skipped")) return "skipped";
  if (states.includes("notPublished")) return "notPublished";
  return null;
}

export function matchesAbsFilter(state: AbsPublicationState | null, filter: AbsFilter): boolean {
  if (filter === "all") return true;
  return state === filter;
}
