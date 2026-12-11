/**
 * Calendar view state and date arithmetic (master TODO 061–075).
 *
 * Every date here is a LOCAL calendar date as a YYYY-MM-DD string. Arithmetic goes through
 * local `Date` components (never `toISOString()`, which is UTC) so the day never shifts around
 * midnight or across a DST change; noon is used as the working hour so a 23-hour DST day still
 * lands on the intended date.
 */
import { displayDay } from "./format.js";
import { t } from "../i18n/messages.js";

export const CALENDAR_VIEWS = ["month", "week", "day", "agenda", "list"] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];

export const CALENDAR_DOMAINS = ["movie", "episode", "comic", "podcast", "audiobook", "book"] as const;
export type CalendarDomain = (typeof CALENDAR_DOMAINS)[number];

export const CALENDAR_STATUSES = ["downloaded", "missing", "unaired", "unmonitored"] as const;
export type CalendarStatus = (typeof CALENDAR_STATUSES)[number];

export type WeekStart = 0 | 1;

export interface CalendarSearch {
  view?: CalendarView | undefined;
  /** anchor date (YYYY-MM-DD, local) — the day/week/month on screen */
  at?: string | undefined;
  /** comma-separated domain allow-list; absent = all */
  domains?: string | undefined;
  /** comma-separated status allow-list; absent = all */
  status?: string | undefined;
  monitored?: "monitored" | "unmonitored" | undefined;
  /** agenda/list window in days (bounded) */
  past?: number | undefined;
  future?: number | undefined;
}

export interface CalendarEntry {
  id: string;
  domain: CalendarDomain;
  date: string;
  at: string | null;
  releaseType: string;
  title: string;
  detail: string | null;
  parentId: string | null;
  route: string | null;
  status: CalendarStatus;
  monitored: boolean;
  hasFile: boolean;
  /** VI023: season premiere or finale; absent on older servers */
  milestone?: "premiere" | "finale";
  /** VI015: same-origin poster of the title (absent without artwork or on older servers) */
  posterUrl?: string;
  bookSeriesAnnouncement?: { authorId: string; seriesName: string; seriesPosition: number; previousWorkId: string; dateSource: "googlebooks" | "openlibrary" | "manual"; followPath: string };
}

export interface CalendarResponse {
  bookAnnouncementsIncomplete: boolean;
  range: { start: string; end: string };
  entries: CalendarEntry[];
  counts: { total: number; byDomain: Record<CalendarDomain, number>; byStatus: Record<CalendarStatus, number> };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const AGENDA_PAST_DEFAULT = 7;
export const AGENDA_FUTURE_DEFAULT = 30;
export const AGENDA_MAX_DAYS = 180;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local calendar date of a Date. */
export function isoLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function todayLocal(now: Date = new Date()): string {
  return displayDay(now);
}

/** A local Date at noon on the given calendar day (safe for day arithmetic across DST). */
export function parseLocalDate(iso: string): Date {
  return new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)), 12, 0, 0, 0);
}

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  return isoLocalDate(parseLocalDate(value)) === value;
}

/** Reject a malformed calendar section before its rows reach the dashboard render. */
export function validateCalendarEntries(entries: CalendarEntry[] | undefined): void {
  if (!Array.isArray(entries) || !entries.every(entry =>
    entry && typeof entry.id === "string" && typeof entry.title === "string" &&
    isCalendarDate(entry.date) && CALENDAR_DOMAINS.includes(entry.domain) &&
    CALENDAR_STATUSES.includes(entry.status) &&
    [entry.detail, entry.route, entry.at, entry.parentId, entry.posterUrl].every(
      value => value == null || typeof value === "string"
    )
  )) throw new Error(t("calendar.invalidResponse"));
}

export function addDays(iso: string, n: number): string {
  const d = parseLocalDate(iso);
  d.setDate(d.getDate() + n);
  return isoLocalDate(d);
}

export function addMonths(iso: string, n: number): string {
  const d = parseLocalDate(iso);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  // clamp to the last day of the target month (Jan 31 + 1 month = Feb 28/29, not Mar 3)
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0, 12).getDate();
  d.setDate(Math.min(day, last));
  return isoLocalDate(d);
}

export function startOfWeek(iso: string, weekStart: WeekStart): string {
  const d = parseLocalDate(iso);
  const diff = (d.getDay() - weekStart + 7) % 7;
  return addDays(iso, -diff);
}

export function startOfMonth(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}

export function endOfMonth(iso: string): string {
  const d = parseLocalDate(iso);
  return isoLocalDate(new Date(d.getFullYear(), d.getMonth() + 1, 0, 12));
}

/** Weekday index (0 = Sunday) of a local calendar date. */
export function weekdayOf(iso: string): number {
  return parseLocalDate(iso).getDay();
}

/**
 * The month grid: whole weeks covering the anchor's month, so the first and last rows carry
 * neighbouring-month days (flagged `inMonth: false`). Always 4–6 rows of exactly 7 days.
 */
export function monthGrid(anchor: string, weekStart: WeekStart): { year: number; month: number; weeks: { date: string; inMonth: boolean }[][] } {
  const first = startOfMonth(anchor);
  const last = endOfMonth(anchor);
  const month = Number(anchor.slice(5, 7));
  const year = Number(anchor.slice(0, 4));
  let cursor = startOfWeek(first, weekStart);
  const weeks: { date: string; inMonth: boolean }[][] = [];
  while (cursor <= last) {
    const week: { date: string; inMonth: boolean }[] = [];
    for (let i = 0; i < 7; i++) {
      week.push({ date: cursor, inMonth: cursor.slice(0, 7) === anchor.slice(0, 7) });
      cursor = addDays(cursor, 1);
    }
    weeks.push(week);
  }
  return { year, month, weeks };
}

export function parseCalendarSearch(raw: Record<string, unknown>): CalendarSearch {
  const out: CalendarSearch = {};
  if (typeof raw.view === "string" && (CALENDAR_VIEWS as readonly string[]).includes(raw.view)) out.view = raw.view as CalendarView;
  if (isCalendarDate(raw.at)) out.at = raw.at;
  const list = (value: unknown, allowed: readonly string[]): string | undefined => {
    if (typeof value !== "string") return undefined;
    const kept = [...new Set(value.split(",").map((v) => v.trim()).filter((v) => allowed.includes(v)))];
    return kept.length > 0 && kept.length < allowed.length ? kept.join(",") : undefined;
  };
  const domains = list(raw.domains, CALENDAR_DOMAINS);
  if (domains) out.domains = domains;
  const status = list(raw.status, CALENDAR_STATUSES);
  if (status) out.status = status;
  if (raw.monitored === "monitored" || raw.monitored === "unmonitored") out.monitored = raw.monitored;
  const days = (value: unknown): number | undefined => {
    const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN;
    return Number.isInteger(n) && n >= 0 && n <= AGENDA_MAX_DAYS ? n : undefined;
  };
  const past = days(raw.past);
  if (past != null) out.past = past;
  const future = days(raw.future);
  if (future != null) out.future = future;
  return out;
}

/** The date window a view needs from the server, plus the human label for the header. */
export function rangeFor(search: CalendarSearch, today: string, weekStart: WeekStart): { start: string; end: string; anchor: string; view: CalendarView } {
  const view = search.view ?? "month";
  const anchor = search.at ?? today;
  switch (view) {
    case "month": {
      const grid = monthGrid(anchor, weekStart);
      return { start: grid.weeks[0]![0]!.date, end: grid.weeks[grid.weeks.length - 1]![6]!.date, anchor, view };
    }
    case "week": {
      const start = startOfWeek(anchor, weekStart);
      return { start, end: addDays(start, 6), anchor, view };
    }
    case "day":
      return { start: anchor, end: anchor, anchor, view };
    case "agenda":
    case "list": {
      const past = search.past ?? AGENDA_PAST_DEFAULT;
      const future = search.future ?? AGENDA_FUTURE_DEFAULT;
      return { start: addDays(anchor, -past), end: addDays(anchor, future), anchor, view };
    }
  }
}

/** Previous/next navigation moves by the unit of the view; "today" resets the anchor. */
export function shiftAnchor(view: CalendarView, anchor: string, direction: -1 | 1, search: CalendarSearch): string {
  switch (view) {
    case "month":
      return addMonths(startOfMonth(anchor), direction);
    case "week":
      return addDays(anchor, 7 * direction);
    case "day":
      return addDays(anchor, direction);
    case "agenda":
    case "list": {
      const span = (search.past ?? AGENDA_PAST_DEFAULT) + (search.future ?? AGENDA_FUTURE_DEFAULT) + 1;
      return addDays(anchor, span * direction);
    }
  }
}

/**
 * The LOCAL day an entry belongs to. A date-only entry is already a calendar date in its domain's
 * semantics and is never shifted; an entry with a real instant is bucketed by the viewer's clock.
 */
export function localDayOf(entry: Pick<CalendarEntry, "date" | "at">): string {
  if (entry.at) {
    const d = new Date(entry.at);
    if (!Number.isNaN(d.getTime())) return displayDay(d);
  }
  return entry.date;
}

export function buildCalendarQuery(search: CalendarSearch, range: { start: string; end: string }): string {
  // Timed entries are queried by UTC day. Their displayed day may fall one day on either side.
  const params = new URLSearchParams({ start: addDays(range.start, -1), end: addDays(range.end, 1) });
  if (search.domains) params.set("domains", search.domains);
  if (search.status) params.set("status", search.status);
  if (search.monitored) params.set("monitored", search.monitored);
  return `/calendar?${params.toString()}`;
}

export function entriesInCalendarRange(entries: CalendarEntry[], { start, end }: { start: string; end: string }): CalendarEntry[] {
  return entries.filter(entry => {
    const day = localDayOf(entry);
    return day >= start && day <= end;
  });
}

export function groupByLocalDay(entries: CalendarEntry[]): Map<string, CalendarEntry[]> {
  const byDay = new Map<string, CalendarEntry[]>();
  for (const entry of entries) {
    const day = localDayOf(entry);
    const items = byDay.get(day);
    if (items) items.push(entry);
    else byDay.set(day, [entry]);
  }
  return new Map([...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * SN013: the first thing still to come on or after `today`, for an empty "This week": it names a
 * date instead of saying nothing. Null when nothing is scheduled.
 */
export function nextUpcoming(entries: readonly CalendarEntry[], today: string): { entry: CalendarEntry; day: string } | null {
  let best: { entry: CalendarEntry; day: string } | null = null;
  for (const entry of entries) {
    const day = localDayOf(entry);
    if (day < today) continue;
    if (!best || day < best.day) best = { entry, day };
  }
  return best;
}

/**
 * SN014: the local clock time a release becomes available, when the source gave a real instant
 * (an episode that airs in the US evening is here in the early morning). Null for date-only entries.
 */
export function availableFrom(entry: Pick<CalendarEntry, "at">): Date | null {
  if (!entry.at) return null;
  const at = new Date(entry.at);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Locale-aware month/day labels; the date is built from local components so it never shifts. */
export function formatDay(iso: string, options: Intl.DateTimeFormatOptions, locale?: string): string {
  return parseLocalDate(iso).toLocaleDateString(locale, options);
}

/**
 * VI016: the first two days of an upcoming-days list read as "today" and "tomorrow"; later days keep
 * their weekday and date. Returns null when the day is neither.
 */
export function relativeDayKind(iso: string, today: string): "today" | "tomorrow" | null {
  if (iso === today) return "today";
  if (iso === addDays(today, 1)) return "tomorrow";
  return null;
}

export function weekdayLabels(weekStart: WeekStart, locale?: string): string[] {
  // 2024-01-07 is a Sunday; walk from the configured week start
  const base = addDays("2024-01-07", weekStart);
  return Array.from({ length: 7 }, (_, i) => formatDay(addDays(base, i), { weekday: "short" }, locale));
}

/**
 * VI024: today's entries split around the current moment, so a "now" line can sit between what
 * already aired and what is still to come. Entries without a time are all-day and stay before the
 * line; the order within each side is kept. Null when nothing has a time, so no line is drawn.
 */
export function splitAtNow<T extends { at: string | null }>(
  entries: readonly T[],
  now: number = Date.now()
): { before: T[]; after: T[] } | null {
  const timed = (entry: T): number | null => {
    if (!entry.at) return null;
    const at = Date.parse(entry.at);
    return Number.isFinite(at) ? at : null;
  };
  if (!entries.some((entry) => timed(entry) !== null)) return null;
  const before: T[] = [];
  const after: T[] = [];
  for (const entry of entries) {
    const at = timed(entry);
    (at !== null && at > now ? after : before).push(entry);
  }
  return { before, after };
}
