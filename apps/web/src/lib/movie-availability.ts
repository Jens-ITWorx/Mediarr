import { t } from "../i18n/messages.js";
import { formatDate } from "./format.js";
import { readMovieSearchWindow, type MovieSearchWindow } from "./movie-search-window.js";
/** Radarr-class minimum availability (ledger #269); mirrors packages/domain movie-availability. */
export const MINIMUM_AVAILABILITY_OPTIONS = [
  { value: "announced", get label() { return t("residual.announced_07dfab"); } },
  { value: "in_cinemas", get label() { return t("residual.in_cinemas_c34a84"); } },
  { value: "released", get label() { return t("downloadAdoptionBatch.released"); } },
] as const;

export type MinimumAvailability = (typeof MINIMUM_AVAILABILITY_OPTIONS)[number]["value"];
/** Pre-0131 movies (owner decision 2026-10-28) keep the previous status-only rule. */
export const LEGACY_MINIMUM_AVAILABILITY = "legacy_status";
export const LEGACY_MINIMUM_AVAILABILITY_LABEL = () => t("residual.previous_behaviour_status_only_4c391e");
export type StoredMinimumAvailability = MinimumAvailability | typeof LEGACY_MINIMUM_AVAILABILITY;

export interface MovieAvailability {
  searchWindow?: MovieSearchWindow;
  minimumAvailability: StoredMinimumAvailability;
  available: boolean;
  /** Hunts/RSS may search it; legacy movies are never gated there. */
  automaticSearch?: boolean;
  availableFrom: string | null;
  reason: string;
  /** FS044 — each Radarr mode evaluated for this movie (detail response only). */
  choices?: MovieAvailabilityChoice[];
  /** FS021 — Belgian (or else earliest) cinema, digital and physical dates (detail response only). */
  releaseDates?: {
    region: string | null;
    cinema: string | null;
    digital: string | null;
    physical: string | null;
  };
}

export interface HeroReleaseDate {
  kind: "cinema" | "digital" | "physical";
  date: string | null;
  /** the date the chosen minimum availability waits for */
  chosen: boolean;
}

/**
 * FS021 — the three release dates for the hero with the one the minimum availability waits for
 * marked: In cinemas waits for the cinema date, Released for the earliest home (digital/physical)
 * date. Null when the server sent no dates or none is known.
 */
export function heroReleaseDates(a: MovieAvailability | null | undefined): HeroReleaseDate[] | null {
  const dates = a?.releaseDates;
  if (!dates || (!dates.cinema && !dates.digital && !dates.physical)) return null;
  const home = [dates.digital, dates.physical].filter((d): d is string => !!d).sort()[0] ?? null;
  return (["cinema", "digital", "physical"] as const).map((kind) => ({
    kind,
    date: dates[kind],
    chosen:
      dates[kind] !== null &&
      ((a.minimumAvailability === "in_cinemas" && kind === "cinema") ||
        (a.minimumAvailability === "released" && kind !== "cinema" && dates[kind] === home)),
  }));
}

export interface MovieAvailabilityChoice {
  minimumAvailability: MinimumAvailability;
  available: boolean;
  availableFrom: string | null;
}

/** "Searches from 12 Mar 2026", "Wanted now" or "Date not known yet" for one choice. */
export function availabilityChoiceDate(
  choice: MovieAvailabilityChoice,
  today: string = new Date().toISOString().slice(0, 10)
): string {
  if (choice.availableFrom && choice.availableFrom > today)
    return t("availability.choice.from", { date: formatDate(choice.availableFrom) });
  if (choice.available)
    return choice.availableFrom
      ? t("availability.choice.since", { date: formatDate(choice.availableFrom) })
      : t("availability.choice.now");
  return t("availability.choice.unknown");
}

export function minimumAvailabilityLabel(value: StoredMinimumAvailability): string {
  if (value === LEGACY_MINIMUM_AVAILABILITY) return LEGACY_MINIMUM_AVAILABILITY_LABEL();
  return MINIMUM_AVAILABILITY_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

/** One-line operator summary of when the movie becomes wanted. */
export function availabilitySummary(a: MovieAvailability): string {
  const window = readMovieSearchWindow(a.searchWindow);
  if (a.reason === "early_search_date" && a.available && window?.state === "open" && window.searchFrom)
    return t("movieWindow.summaryEarly", { date: formatDate(window.searchFrom), region: window.region });
  if (a.minimumAvailability === LEGACY_MINIMUM_AVAILABILITY)
    return a.available
      ? t("residual.previous_behaviour_status_only_wanted_because_its_st_60bde4")
      : t("residual.previous_behaviour_status_only_not_wanted_until_its__3c526f");
  if (a.minimumAvailability === "announced")
    return t("residual.wanted_as_soon_as_it_is_monitored_minimum_availabili_a5445b");
  const label = minimumAvailabilityLabel(a.minimumAvailability).toLowerCase();
  if (a.available)
    return a.availableFrom
      ? t("residual.available_since_value0_minimum_availability_value1_b07170", { value0: a.availableFrom, value1: label })
      : t("residual.available_minimum_availability_value0_e10061", { value0: label });
  return a.availableFrom
    ? t("residual.not_wanted_until_value0_minimum_availability_value1_78bafd", { value0: a.availableFrom, value1: label })
    : t("residual.not_released_yet_not_wanted_until_it_is_value0_minim_aeb9a9", { value0: label });
}

/**
 * FS046 — what a minimum availability means for a title being added, using the provider's
 * primary release date when the search result has one. Exact digital dates arrive with enrichment.
 */
export function addAvailabilityHint(value: MinimumAvailability, releaseDate: string | null): string {
  if (value === "announced") return t("availability.add.announced");
  const date = releaseDate && /^\d{4}-\d{2}-\d{2}/.test(releaseDate) ? releaseDate.slice(0, 10) : null;
  if (value === "in_cinemas")
    return date
      ? t("availability.add.inCinemasFrom", { date: formatDate(date) })
      : t("availability.add.inCinemas");
  return date
    ? t("availability.add.releasedAfter", { date: formatDate(date) })
    : t("availability.add.released");
}
