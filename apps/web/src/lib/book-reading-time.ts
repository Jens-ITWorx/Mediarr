import { t } from "../i18n/messages.js";

/** OM042: an average reader manages about 50 printed pages an hour (roughly 250 words a minute). */
export const PAGES_PER_HOUR = 50;

/** The page count Mediarr recorded from a provider, or null when none is known or it is implausible. */
export function bookPageCount(metadata: readonly { field: string; value: unknown }[] | null | undefined): number | null {
  const row = metadata?.find((field) => field.field === "pageCount");
  const value = typeof row?.value === "string" ? Number(row.value) : row?.value;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 20_000) return null;
  return value;
}

/** Whole hours of estimated reading time; 0 means under an hour. */
export function readingHours(pages: number): number {
  return Math.round(pages / PAGES_PER_HOUR);
}

/** "412 pages · about 8 hours of reading", or null when no page count is known. */
export function bookLengthLine(pages: number | null): string | null {
  if (pages === null) return null;
  const hours = readingHours(pages);
  const time =
    hours < 1
      ? t("bookReadingTime.underHour")
      : t(hours === 1 ? "bookReadingTime.hour" : "bookReadingTime.hours", { count: hours });
  return t("bookReadingTime.line", { pages, time });
}
