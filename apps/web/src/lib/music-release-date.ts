import { t } from "../i18n/messages.js";
import { isPartialCalendarDate } from "@mediarr/contracts";

export function musicReleaseDateLabel(date: unknown, year: unknown): string {
  if (isPartialCalendarDate(date) && Number(date.slice(0, 4)) === year) return date;
  return typeof year === "number" && Number.isInteger(year) && year > 0 && year <= 9999
    ? String(year)
    : t("seriesPage.unknown");
}
