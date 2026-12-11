export interface ScheduleEntryView {
  name: string;
  jobType: string;
  enabled: boolean;
  everyMs: number | null;
  nextRunAt: string;
  lastEnqueuedAt: string | null;
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
}

export interface DayRuns {
  /** run moments inside the day, as a fraction 0..1 of the day */
  marks: number[];
  /** more runs fall in the day than are drawn */
  frequent: boolean;
  /** the last recorded outcome is a failure newer than the last success */
  failing: boolean;
}

const MAX_MARKS = 48;

/**
 * FE016: when a recurring task runs within [dayStart, dayEnd): stepped from its next planned run by
 * its interval in both directions. A disabled task, or one without a readable interval or next run,
 * has no marks (it is not drawn as if it ran).
 */
export function dayRuns(entry: ScheduleEntryView, dayStart: number, dayEnd: number): DayRuns {
  const failing =
    entry.lastFailedAt !== null &&
    (entry.lastSucceededAt === null || Date.parse(entry.lastFailedAt) > Date.parse(entry.lastSucceededAt));
  const next = Date.parse(entry.nextRunAt);
  if (!entry.enabled || !entry.everyMs || !Number.isFinite(next) || dayEnd <= dayStart)
    return { marks: [], frequent: false, failing };
  const every = entry.everyMs;
  // the first run at or after dayStart on the same grid as `next`
  const first = next - Math.floor((next - dayStart) / every) * every;
  const total = first >= dayEnd ? 0 : Math.floor((dayEnd - 1 - first) / every) + 1;
  const marks: number[] = [];
  const step = total > MAX_MARKS ? Math.ceil(total / MAX_MARKS) : 1;
  for (let index = 0; index < total; index += step)
    marks.push((first + index * every - dayStart) / (dayEnd - dayStart));
  return { marks, frequent: total > MAX_MARKS, failing };
}

/** Local midnight-to-midnight bounds of the day containing `now`. */
export function localDayBounds(now: Date): { start: number; end: number } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  return { start, end };
}
