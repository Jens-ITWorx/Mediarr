import { t, type MessageKey } from "../i18n/messages.js";

/** ST082: a quiet-hours window as the server stores it: `HH:MM-HH:MM` plus optional `@1,2,…` (ISO). */
export interface QuietHours {
  start: string;
  end: string;
  /** ISO weekdays, 1 = Monday; empty means every day */
  days: number[];
}

const WINDOW = /^(\d{2}:\d{2})-(\d{2}:\d{2})(?:@([1-7](?:,[1-7]){0,6}))?$/;

export function parseQuietHours(value: string | null | undefined): QuietHours | null {
  const m = WINDOW.exec((value ?? "").trim());
  if (!m) return null;
  const days = m[3] ? [...new Set(m[3].split(",").map(Number))].sort((a, b) => a - b) : [];
  return { start: m[1]!, end: m[2]!, days: days.length === 7 ? [] : days };
}

export function formatQuietHours(window: QuietHours): string {
  const days = [...new Set(window.days)].sort((a, b) => a - b);
  return days.length === 0 || days.length === 7
    ? `${window.start}-${window.end}`
    : `${window.start}-${window.end}@${days.join(",")}`;
}

const DAY_KEYS: Record<number, MessageKey> = {
  1: "quietHours.day.1",
  2: "quietHours.day.2",
  3: "quietHours.day.3",
  4: "quietHours.day.4",
  5: "quietHours.day.5",
  6: "quietHours.day.6",
  7: "quietHours.day.7",
};

export function dayLabel(day: number): string {
  return t(DAY_KEYS[day]!);
}

/** "mon to fri", "mon, wed, fri": consecutive runs of three or more collapse into a range. */
export function describeDays(days: readonly number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.length === 0 || sorted.length === 7) return t("quietHours.everyDay");
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    if (j - i >= 2) parts.push(t("quietHours.range", { from: dayLabel(sorted[i]!), to: dayLabel(sorted[j]!) }));
    else for (let k = i; k <= j; k++) parts.push(dayLabel(sorted[k]!));
    i = j + 1;
  }
  return parts.join(", ");
}

/** The readable sentence: "Quiet from 23:00 to 07:00, mon to fri". */
export function quietHoursSentence(value: string | null | undefined): string | null {
  const window = parseQuietHours(value);
  if (!window) return null;
  return t("quietHours.sentence", { start: window.start, end: window.end, days: describeDays(window.days) });
}

/** The compact form for a rule's summary line: "23:00-07:00" or "23:00-07:00 (mon to fri)". */
export function quietHoursShort(value: string | null | undefined): string | null {
  const window = parseQuietHours(value);
  if (!window) return value ?? null;
  const span = `${window.start}-${window.end}`;
  return window.days.length ? `${span} (${describeDays(window.days)})` : span;
}
