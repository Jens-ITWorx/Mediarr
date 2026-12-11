import { t } from "../i18n/messages.js";
import { cardSize } from "./format.js";

/** "2 u 35 min" / "48 min"; null without a usable runtime. */
export function runtimeLabel(minutes: number | null | undefined): string | null {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  const whole = Math.round(minutes);
  return whole >= 60
    ? t("detail.runtime.hours", { hours: Math.floor(whole / 60), minutes: whole % 60 })
    : t("detail.runtime.minutes", { minutes: whole });
}

/**
 * FS008: a movie card reads year and length, as a viewer chooses a film; the disk size takes the
 * length's place only while the grid is sorted by size, or when no runtime is known.
 */
export function movieCardSubtitle(
  row: { year: number | null; runtimeMinutes?: number | undefined; sizeBytes?: number | null | undefined },
  sort: string | undefined,
  unknownSize: string
): string {
  const length = sort === "size" ? null : runtimeLabel(row.runtimeMinutes);
  const second = length ?? cardSize(row.sizeBytes, unknownSize);
  // AU-D05: providers store an unannounced year as 0; that reads as a year, so it is left out.
  const year = typeof row.year === "number" && row.year > 0 ? row.year : null;
  return [year, second].filter((value) => value != null).join(" · ");
}

/**
 * FS011: a followed movie that is not out yet counts down ("in 23 days") when the date is within
 * three months; further out, or when the date is unreadable, the caller shows the date itself.
 */
export function releaseCountdown(availableFrom: string | null | undefined, now: number, locale: string): string | null {
  if (!availableFrom) return null;
  const day = availableFrom.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const today = new Date(now);
  const startOfToday = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const days = Math.round((Date.parse(`${day}T00:00:00Z`) - startOfToday) / 86_400_000);
  if (!Number.isFinite(days) || days < 0 || days > 92) return null;
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day");
}
