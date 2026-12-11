import type { Db } from "@mediarr/database";

export interface ScheduleTimelineEntry {
  name: string;
  jobType: string;
  enabled: boolean;
  /** repeat interval; null when the stored schedule is not a readable interval */
  everyMs: number | null;
  nextRunAt: string;
  lastEnqueuedAt: string | null;
  /** the latest finished run of this job type that succeeded / failed, if any is recorded */
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
}

const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : typeof value === "string" && value ? value : null;

function intervalOf(schedule: string): number | null {
  try {
    const parsed = JSON.parse(schedule) as { kind?: unknown; everyMs?: unknown };
    return parsed.kind === "interval" &&
      typeof parsed.everyMs === "number" &&
      Number.isFinite(parsed.everyMs) &&
      parsed.everyMs >= 1000
      ? parsed.everyMs
      : null;
  } catch {
    return null;
  }
}

/**
 * FE016: every recurring task with its interval, next run and last recorded success/failure, for a
 * timeline of the day. Read-only. Adult job types stay outside the adult privacy scope.
 */
export async function scheduleTimeline(
  db: Db,
  scope: { adult: boolean } = { adult: false }
): Promise<ScheduleTimelineEntry[]> {
  const schedules = (await db.selectFrom("job_schedules").selectAll().orderBy("name").execute()).filter(
    (row) => scope.adult || !row.job_type.startsWith("adult.")
  );
  const types = [...new Set(schedules.map((row) => row.job_type))];
  const outcomes = types.length
    ? await db
        .selectFrom("jobs")
        .select((eb) => ["type", "status", eb.fn.max("finished_at").as("finished_at")])
        .where("type", "in", types)
        .where("status", "in", ["succeeded", "failed"])
        .groupBy(["type", "status"])
        .execute()
    : [];
  const last = new Map<string, string | null>();
  for (const row of outcomes) last.set(`${row.type}:${row.status}`, iso(row.finished_at));
  return schedules.map((row) => ({
    name: row.name,
    jobType: row.job_type,
    enabled: Number(row.enabled) === 1,
    everyMs: intervalOf(row.schedule),
    nextRunAt: iso(row.next_run_at) ?? "",
    lastEnqueuedAt: iso(row.last_enqueued_at),
    lastSucceededAt: last.get(`${row.job_type}:succeeded`) ?? null,
    lastFailedAt: last.get(`${row.job_type}:failed`) ?? null,
  }));
}
