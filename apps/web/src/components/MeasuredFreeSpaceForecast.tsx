import { t } from "../i18n/messages.js";
import { formatBytes, formatDate } from "../lib/format.js";
import { forecastLine, type FreeSpaceForecast } from "../lib/free-space-forecast.js";

const TONE_CLASS = {
  neutral: "text-ink-2",
  success: "text-ink-2",
  warning: "text-warning",
  danger: "text-danger",
} as const;

/**
 * FE004: "full in N days" fitted on measured free space, or an honest "too few measurements".
 * Renders nothing for an older server or a pool whose capacity cannot be extrapolated.
 */
export function MeasuredFreeSpaceForecast({ forecast }: { forecast: FreeSpaceForecast | null | undefined }) {
  const line = forecastLine(forecast);
  if (line.kind === "unavailable") return null;
  const text =
    line.kind === "insufficient"
      ? t("uxHealth.freeSpace.insufficient", { samples: line.samples })
      : line.kind === "stable"
        ? t("uxHealth.freeSpace.stable")
        : t("uxHealth.freeSpace.filling", {
            days: line.daysUntilFull ?? 0,
            date: line.fullAt ? formatDate(line.fullAt) : "",
            perDay: formatBytes(line.bytesPerDay ?? 0),
          });
  return <p className={`text-meta ${TONE_CLASS[line.tone]}`}>{text}</p>;
}
