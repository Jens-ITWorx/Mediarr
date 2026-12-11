/**
 * OM086: the episode filter chips on a podcast page. Trailers and bonus episodes ("extras") get
 * their own chip only when the server counted at least one, or when the view already shows them;
 * an older server without the count never shows the chip.
 */
export type EpisodeFilter = "all" | "downloaded" | "wanted" | "skipped" | "failed" | "extras";

const BASE: EpisodeFilter[] = ["all", "downloaded", "wanted", "skipped", "failed"];

export function visibleEpisodeFilters(
  counts: Partial<Record<EpisodeFilter, unknown>> | null | undefined,
  current: EpisodeFilter
): EpisodeFilter[] {
  const extras = counts?.extras;
  const known = typeof extras === "number" && Number.isInteger(extras) && extras > 0;
  return known || current === "extras" ? [...BASE, "extras"] : [...BASE];
}

/** The count beside a chip; an unknown count shows a dash, never zero. */
export function episodeFilterCount(
  counts: Partial<Record<EpisodeFilter, unknown>> | null | undefined,
  filter: EpisodeFilter
): string {
  const value = counts?.[filter];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : "—";
}
