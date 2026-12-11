/** Shared Intl-based formatting primitives (constitution: localize dates/numbers/units). */

import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { intlTimeOptions, readTimePreferences } from "./time-preferences.js";

// Dutch UI formats as nl-BE; English keeps the browser's own regional formats.
const locale =
  readUiLocale() === "nl"
    ? intlLocale("nl")
    : typeof navigator !== "undefined"
      ? navigator.language
      : "en";
// ST123: the time zone and clock style this browser chose (none = the browser's own)
const timeOptions = intlTimeOptions(readTimePreferences());

// Constructing an Intl formatter is the expensive part; a table of a thousand rows asked for the
// same three formatters a few thousand times per render. One instance per locale and option set.
const formatters = new Map<string, unknown>();
function cached<T>(kind: string, tag: string | undefined, options: object | undefined, make: () => T): T {
  const key = kind + "|" + (tag ?? "") + "|" + JSON.stringify(options ?? {});
  let formatter = formatters.get(key) as T | undefined;
  if (!formatter) formatters.set(key, (formatter = make()));
  return formatter;
}
const dateTimeFormat = (tag?: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat =>
  cached("d", tag, options, () => new Intl.DateTimeFormat(tag, options));
const numberFormat = (tag?: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat =>
  cached("n", tag, options, () => new Intl.NumberFormat(tag, options));
const relativeTimeFormat = (tag?: string, options?: Intl.RelativeTimeFormatOptions): Intl.RelativeTimeFormat =>
  cached("r", tag, options, () => new Intl.RelativeTimeFormat(tag, options));

export function formatDateTime(iso: string | null | undefined): string {
  // an absent or unreadable time reads as a dash instead of crashing the whole page
  const at = iso ? new Date(iso) : null;
  if (!at || !Number.isFinite(at.getTime())) return "—";
  return dateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", ...timeOptions }).format(at);
}

/** Day and month ("3 nov."), for short evidence labels such as a file's last check. */
export function formatShortDate(iso: string): string {
  return dateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    ...(timeOptions.timeZone ? { timeZone: timeOptions.timeZone } : {}),
  }).format(new Date(iso));
}

/** Clock time only ("14:02"), for moments within the current day such as a stall's start. */
export function formatClockTime(at: number | string): string {
  return dateTimeFormat(locale, { timeStyle: "short", ...timeOptions }).format(new Date(at));
}

/** Calendar day of an instant in the same display zone as formatClockTime. */
export function displayDay(at: Date): string {
  return dateTimeFormat("sv-SE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...timeOptions,
  }).format(at);
}

/** A calendar date ("12 mrt 2026"); a bare YYYY-MM-DD stays that day in every time zone. */
export function formatDate(iso: string): string {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(iso);
  return dateTimeFormat(locale, {
    dateStyle: "medium",
    ...(dateOnly ? { timeZone: "UTC" } : timeOptions.timeZone ? { timeZone: timeOptions.timeZone } : {}),
  }).format(new Date(dateOnly ? `${iso}T00:00:00Z` : iso));
}

export function formatNumber(n: number): string {
  return numberFormat(locale).format(n);
}

/** A share between 0 and 1 as a whole percentage ("87 %"). */
export function formatPercent(share: number): string {
  return numberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(share);
}

const BYTE_UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

/**
 * Size on a library card. Nothing on disk says nothing, so an unreleased title never shows
 * "0 byte"; an unknown size says so.
 */
export function cardSize(bytes: number | null | undefined, unknown: string): string | null {
  if (bytes == null) return unknown;
  return bytes > 0 ? formatBytes(bytes) : null;
}

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  // 999 999 999 bytes rounds to a thousand megabytes; that reads as "1 GB", never "1.000 MB"
  if (Math.round(value) >= 1000 && unit < BYTE_UNITS.length - 1) {
    value = 1;
    unit++;
  }
  return numberFormat(locale, {
    style: "unit",
    unit: BYTE_UNITS[unit],
    maximumFractionDigits: value >= 100 ? 0 : 1,
  }).format(value);
}

const RELATIVE_STEPS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
  ["second", 60],
  ["minute", 60],
  ["hour", 24],
  ["day", 7],
  ["week", 4.35],
  ["month", 12],
  ["year", Number.POSITIVE_INFINITY],
];

/**
 * VI093: a moment within the last week reads as relative time ("2 hours ago"); anything older reads
 * as its date, because "5 weeks ago" is harder to place than "1 Oct".
 */
export function formatRecent(iso: string, now: number = Date.now(), tag: string = locale): string {
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return "—";
  if (now - at > 7 * 86_400_000)
    return dateTimeFormat(tag, {
      dateStyle: "medium",
      ...(timeOptions.timeZone ? { timeZone: timeOptions.timeZone } : {}),
    }).format(new Date(at));
  return formatRelative(iso, now, tag);
}

/** "3 days ago" / "in 2 hours" in the interface language; an unreadable timestamp reads as "—". */
export function formatRelative(iso: string, now: number = Date.now(), tag: string = locale): string {
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return "—";
  let value = (at - now) / 1000;
  for (const [unit, size] of RELATIVE_STEPS) {
    if (Math.abs(value) < size) {
      return relativeTimeFormat(tag, { numeric: "auto" }).format(Math.round(value), unit);
    }
    value /= size;
  }
  return "—";
}
