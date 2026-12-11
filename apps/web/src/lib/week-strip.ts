import { addDays, groupByLocalDay, relativeDayKind, type CalendarEntry } from "./calendar.js";

/**
 * VI015: Home's "This week" as a strip of seven day columns starting today, each holding the small
 * posters of what lands that day. Empty days stay in the strip so a title sits on its own weekday.
 */
export interface WeekStripDay<E> {
  day: string;
  kind: "today" | "tomorrow" | null;
  items: E[];
}

export function weekStrip<E extends CalendarEntry>(entries: readonly E[], today: string): WeekStripDay<E>[] {
  const byDay = groupByLocalDay([...entries]) as Map<string, E[]>;
  return Array.from({ length: 7 }, (_, index) => {
    const day = addDays(today, index);
    return { day, kind: relativeDayKind(day, today), items: byDay.get(day) ?? [] };
  });
}

/** Only a same-origin artwork path is used as a poster; anything else falls back to the media icon. */
export function weekStripPoster(value: unknown): string | null {
  return typeof value === "string" && value.startsWith("/api/v1/artwork/") ? value : null;
}
