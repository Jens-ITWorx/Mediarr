/**
 * ST060: the bandwidth schedule as a 7 × 24 week grid. A painted cell means "the alternative speed
 * applies during this hour" (server time); everything else stays unlimited. The grid is a view on
 * the same window list the server stores, so it only edits schedules it can represent exactly.
 */
export interface GridWindow {
  start: string;
  end: string;
  downloadKiBps: number | null;
  uploadKiBps: number | null;
  /** 0 = Sunday … 6 = Saturday; absent = every day */
  days?: number[];
}

export interface AltLimits {
  downloadKiBps: number | null;
  uploadKiBps: number | null;
}

/** grid[day][hour], day 0 = Sunday (JavaScript getDay), hour 0–23 */
export type WeekGrid = boolean[][];

/** The server keeps at most this many windows (see MAX_BANDWIDTH_WINDOWS). */
export const MAX_GRID_WINDOWS = 48;

/** Rows in reading order for a Dutch/Belgian week: Monday first. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

export function emptyGrid(): WeekGrid {
  return Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => false));
}

const hourOf = (time: string): number | null => {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match || match[2] !== "00") return null;
  const hour = Number(match[1]);
  return hour >= 0 && hour <= 23 ? hour : null;
};
const pad = (hour: number) => `${String(hour % 24).padStart(2, "0")}:00`;

export type GridReading =
  | { ok: true; grid: WeekGrid; limits: AltLimits | null }
  | { ok: false; reason: "mixed-limits" | "not-whole-hours" | "no-limit" };

/**
 * Reads a saved window list into the grid. Only schedules that use whole hours and one shared
 * alternative speed fit; anything else stays editable in the list, never silently rewritten.
 */
export function gridFromWindows(windows: readonly GridWindow[]): GridReading {
  const grid = emptyGrid();
  let limits: AltLimits | null = null;
  for (const window of windows) {
    if (window.downloadKiBps === null && window.uploadKiBps === null)
      return { ok: false, reason: "no-limit" };
    if (
      limits &&
      (limits.downloadKiBps !== window.downloadKiBps || limits.uploadKiBps !== window.uploadKiBps)
    )
      return { ok: false, reason: "mixed-limits" };
    limits = { downloadKiBps: window.downloadKiBps, uploadKiBps: window.uploadKiBps };
    const start = hourOf(window.start);
    const end = hourOf(window.end);
    if (start === null || end === null) return { ok: false, reason: "not-whole-hours" };
    const length = (end - start + 24) % 24 || 24;
    for (const day of window.days ?? [0, 1, 2, 3, 4, 5, 6]) {
      for (let offset = 0; offset < length; offset++) {
        const absolute = start + offset;
        grid[(day + Math.floor(absolute / 24)) % 7]![absolute % 24] = true;
      }
    }
  }
  return { ok: true, grid, limits };
}

/**
 * Turns the painted grid into the fewest whole-hour windows: one run of hours per day, and days
 * with the identical run share one window. A run that fills a whole day is split at noon, because
 * a window needs a start different from its end.
 */
export function windowsFromGrid(grid: WeekGrid, limits: AltLimits): GridWindow[] {
  const byRun = new Map<string, { start: number; end: number; days: number[] }>();
  for (let day = 0; day < 7; day++) {
    const row = grid[day] ?? [];
    let hour = 0;
    while (hour < 24) {
      if (!row[hour]) {
        hour++;
        continue;
      }
      const start = hour;
      while (hour < 24 && row[hour]) hour++;
      const runs = start === 0 && hour === 24 ? [[0, 12], [12, 24]] : [[start, hour]];
      for (const [from, to] of runs) {
        const key = `${from}-${to}`;
        const entry = byRun.get(key) ?? { start: from!, end: to!, days: [] };
        entry.days.push(day);
        byRun.set(key, entry);
      }
    }
  }
  return [...byRun.values()]
    .sort((a, b) => a.start - b.start || a.end - b.end || a.days[0]! - b.days[0]!)
    .map((run) => ({
      start: pad(run.start),
      end: pad(run.end),
      downloadKiBps: limits.downloadKiBps,
      uploadKiBps: limits.uploadKiBps,
      ...(run.days.length === 7 ? {} : { days: run.days }),
    }));
}

/** Paints every cell of the rectangle between two corners (a drag) with one value. */
export function paintRange(
  grid: WeekGrid,
  from: { day: number; hour: number },
  to: { day: number; hour: number },
  value: boolean
): WeekGrid {
  const rowFrom = WEEK_ORDER.indexOf(from.day as (typeof WEEK_ORDER)[number]);
  const rowTo = WEEK_ORDER.indexOf(to.day as (typeof WEEK_ORDER)[number]);
  const [r0, r1] = rowFrom <= rowTo ? [rowFrom, rowTo] : [rowTo, rowFrom];
  const [h0, h1] = from.hour <= to.hour ? [from.hour, to.hour] : [to.hour, from.hour];
  const next = grid.map((row) => [...row]);
  for (let row = r0; row <= r1; row++) {
    const day = WEEK_ORDER[row]!;
    for (let hour = h0; hour <= h1; hour++) next[day]![hour] = value;
  }
  return next;
}

export const countPainted = (grid: WeekGrid) =>
  grid.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
