/**
 * ST123: the time zone and clock style this browser shows times in. Chosen per browser like the
 * interface language and applied by the shared formatters on the next page load. An unknown or
 * unsupported stored value falls back to the browser's own zone, never to a guessed one.
 */
export type ClockStyle = "auto" | "24h" | "12h";
export interface TimePreferences {
  /** IANA zone such as Europe/Brussels; null follows the browser */
  timeZone: string | null;
  clock: ClockStyle;
}

const KEY = "mediarr.timePreferences";
export const DEFAULT_TIME_PREFERENCES: TimePreferences = { timeZone: null, clock: "auto" };

/** Zones offered first; any other valid IANA zone stored by an earlier version still works. */
export const COMMON_TIME_ZONES = [
  "Europe/Brussels",
  "Europe/Amsterdam",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length === 0 || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function parseTimePreferences(raw: string | null): TimePreferences {
  if (!raw) return DEFAULT_TIME_PREFERENCES;
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof TimePreferences, unknown>>;
    return {
      timeZone: isValidTimeZone(value.timeZone) ? value.timeZone : null,
      clock: value.clock === "24h" || value.clock === "12h" ? value.clock : "auto",
    };
  } catch {
    return DEFAULT_TIME_PREFERENCES;
  }
}

export function readTimePreferences(): TimePreferences {
  try {
    return parseTimePreferences(localStorage.getItem(KEY));
  } catch {
    return DEFAULT_TIME_PREFERENCES;
  }
}

/** Persist and reload: the formatters read the preference once per page load. */
export function setTimePreferences(next: TimePreferences): void {
  try {
    if (next.timeZone === null && next.clock === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(parseTimePreferences(JSON.stringify(next))));
  } catch {
    return;
  }
  if (typeof location !== "undefined") location.reload();
}

/** The Intl options a time-of-day formatter adds for these preferences. */
export function intlTimeOptions(preferences: TimePreferences): Intl.DateTimeFormatOptions {
  return {
    ...(preferences.timeZone && isValidTimeZone(preferences.timeZone) ? { timeZone: preferences.timeZone } : {}),
    ...(preferences.clock === "24h" ? { hourCycle: "h23" as const } : preferences.clock === "12h" ? { hourCycle: "h12" as const } : {}),
  };
}

/** Live preview of a moment in the chosen zone and clock style. */
export function previewDateTime(at: Date, preferences: TimePreferences, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "full",
    timeStyle: "short",
    ...intlTimeOptions(preferences),
  }).format(at);
}
