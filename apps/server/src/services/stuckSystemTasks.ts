import type { Db } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";

/**
 * SN018: recurring system tasks (job schedules: library scans, backups, RSS sync…) that run far
 * longer than usual or keep failing, for Start. Read-only; it decides nothing and changes nothing.
 *  - overrunning: a running job whose age exceeds 3× its median recent success duration, with a
 *    floor of 15 minutes; without any recorded success the bar is 2 hours;
 *  - failing: the last three finished runs of the task all failed.
 */
export const OVERRUN_FACTOR = 3;
export const OVERRUN_FLOOR_MS = 15 * 60_000;
export const OVERRUN_NO_HISTORY_MS = 2 * 60 * 60_000;
export const FAILING_RUNS = 3;
const HISTORY_RUNS = 20;

export interface StuckSystemTask {
  name: string;
  jobType: string;
  kind: "overrunning" | "failing";
  jobId: string;
  /** overrunning: when the run started; failing: when the latest failed run finished */
  since: string;
  runningMs: number | null;
  typicalMs: number | null;
  failures: number;
  lastError: string | null;
}

interface RunRow {
  id: string;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
}

const ms = (value: string | null): number => (value ? Date.parse(value) : Number.NaN);

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function errorText(raw: string | null): string | null {
  if (!raw) return null;
  let message: unknown = raw;
  try {
    const parsed = JSON.parse(raw) as { message?: unknown };
    if (parsed && typeof parsed === "object" && typeof parsed.message === "string") message = parsed.message;
  } catch {
    /* plain text */
  }
  const text = sanitizeForEgress(message).value;
  return typeof text === "string" && text ? text.slice(0, 300) : null;
}

/** Pure: the verdicts for one task from its running jobs and finished history (newest first). */
export function assessTask(
  task: { name: string; jobType: string },
  running: readonly RunRow[],
  finished: readonly RunRow[],
  now: number
): StuckSystemTask[] {
  const out: StuckSystemTask[] = [];
  const durations = finished
    .filter((run) => run.status === "succeeded")
    .map((run) => ms(run.finished_at) - ms(run.started_at))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const typical = median(durations);
  const limit = typical === null ? OVERRUN_NO_HISTORY_MS : Math.max(OVERRUN_FLOOR_MS, typical * OVERRUN_FACTOR);
  for (const run of running) {
    const age = now - ms(run.started_at);
    if (Number.isFinite(age) && age > limit)
      out.push({
        name: task.name,
        jobType: task.jobType,
        kind: "overrunning",
        jobId: run.id,
        since: run.started_at!,
        runningMs: age,
        typicalMs: typical,
        failures: 0,
        lastError: null,
      });
  }
  const recent = finished.slice(0, FAILING_RUNS);
  if (recent.length === FAILING_RUNS && recent.every((run) => run.status === "failed")) {
    let failures = 0;
    for (const run of finished) {
      if (run.status !== "failed") break;
      failures++;
    }
    out.push({
      name: task.name,
      jobType: task.jobType,
      kind: "failing",
      jobId: recent[0]!.id,
      since: recent[0]!.finished_at ?? "",
      runningMs: null,
      typicalMs: typical,
      failures,
      lastError: errorText(recent[0]!.error),
    });
  }
  return out;
}

export async function stuckSystemTasks(
  db: Db,
  scope: { adult: boolean } = { adult: false },
  now: number = Date.now()
): Promise<StuckSystemTask[]> {
  const schedules = (await db.selectFrom("job_schedules").select(["name", "job_type"]).where("enabled", "=", 1).orderBy("name").execute()).filter(
    (row) => scope.adult || !row.job_type.startsWith("adult.")
  );
  const out: StuckSystemTask[] = [];
  for (const task of schedules) {
    const running = await db
      .selectFrom("jobs")
      .select(["id", "status", "started_at", "finished_at", "error"])
      .where("type", "=", task.job_type)
      .where("status", "=", "running")
      .execute();
    // One ordered index read per status, merged here: "status in (...)" with an order made SQLite
    // fetch and sort every finished run of the type (21,000 for the download check; 2 s on live).
    const newest = (status: "succeeded" | "failed") =>
      db
        .selectFrom("jobs")
        .select(["id", "status", "started_at", "finished_at", "error"])
        .where("type", "=", task.job_type)
        .where("status", "=", status)
        .orderBy("finished_at", "desc")
        .limit(HISTORY_RUNS)
        .execute();
    const finished = [...(await newest("succeeded")), ...(await newest("failed"))]
      .sort((a, b) => (b.finished_at ?? "").localeCompare(a.finished_at ?? ""))
      .slice(0, HISTORY_RUNS);
    out.push(...assessTask({ name: task.name, jobType: task.job_type }, running, finished, now));
  }
  return out;
}
