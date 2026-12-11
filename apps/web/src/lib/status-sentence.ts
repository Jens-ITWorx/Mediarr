import { t } from "../i18n/messages.js";
import { formatDate, formatShortDate } from "./format.js";

/**
 * One sentence beside the movie status chip that answers "can I watch it, and if not, why and
 * when?" (VI113), with a time where the data has one: "On disk since 3 Nov, ready to watch.",
 * "Comes out 12 Dec 2026. …". Built only from data the page already has; nothing is guessed.
 */
export function movieStatusSentence(input: {
  /** discovery times of the present files */
  fileTimes: readonly (string | null | undefined)[];
  monitored: boolean;
  availableFrom?: string | null | undefined;
  available?: boolean | undefined;
  /** Observe mode is on, so automatic search does not run */
  observing?: boolean;
}): string {
  if (input.fileTimes.length > 0) {
    const times = input.fileTimes.filter((value): value is string => !!value && !Number.isNaN(Date.parse(value)));
    if (times.length === 0) return t("detail.stateLine.available");
    const earliest = times.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
    return t("detail.stateLine.availableSince", { date: formatShortDate(earliest) });
  }
  if (!input.monitored) return t("detail.stateLine.unmonitored");
  if (input.available === false)
    return input.availableFrom && !Number.isNaN(Date.parse(input.availableFrom))
      ? t("detail.stateLine.releases", { date: formatDate(input.availableFrom) })
      : t("detail.stateLine.notYet");
  return input.observing ? t("detail.stateLine.missingObserve") : t("detail.stateLine.missing");
}
