import { forgivingMatch } from "./forgiving-search.js";

/**
 * SN043: recurring system tasks (RSS sync, library scan, backup…) are findable in the palette with
 * when they last ran. Opening one leads to the schedule on System, where "Run now" asks the Job
 * Engine to start it (refused, with the reason, while Observe holds changes).
 */
export interface PaletteSchedule {
  name: string;
  jobType: string;
  enabled: boolean;
  lastEnqueuedAt: string | null;
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
}

export const TASK_TARGET = "/system#schedule-timeline";
/** Words that find any task ("task", "taak", "job"…), besides the task's own name. */
const TASK_WORDS = ["task", "tasks", "taak", "taken", "job", "jobs", "schedule", "planning", "systeemtaak"];

/** The latest moment the task ran (succeeded, failed or was started), or null when never. */
export function lastRunAt(schedule: PaletteSchedule): string | null {
  const times = [schedule.lastSucceededAt, schedule.lastFailedAt, schedule.lastEnqueuedAt].filter(
    (value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value))
  );
  return times.sort().at(-1) ?? null;
}

/** Whether the last finished run failed (a later success clears it). */
export function lastRunFailed(schedule: PaletteSchedule): boolean {
  if (!schedule.lastFailedAt) return false;
  return !schedule.lastSucceededAt || schedule.lastFailedAt > schedule.lastSucceededAt;
}

export function matchingTasks(
  schedules: readonly PaletteSchedule[],
  needle: string,
  label: (jobType: string) => string,
  limit = 4
): PaletteSchedule[] {
  const query = needle.trim().toLowerCase();
  if (query.length < 3) return [];
  const all = TASK_WORDS.some((word) => word.startsWith(query) || query.startsWith(word));
  return schedules
    .filter((schedule) => all || forgivingMatch([label(schedule.jobType), schedule.name, schedule.jobType], query))
    .slice(0, limit);
}

/** The palette asks for the schedule only for an administrator who typed enough to search. */
export function paletteLoadsTasks(role: string | null | undefined, needle: string, scope: string | null): boolean {
  return role === "admin" && needle.trim().length >= 3 && (scope === null || scope === "settings");
}
