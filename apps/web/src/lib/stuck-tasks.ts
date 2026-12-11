import { t } from "../i18n/messages.js";

/** SN018: a recurring task that overruns or keeps failing, as GET /system/stuck-tasks reports it. */
export interface StuckTask {
  name: string;
  jobType: string;
  kind: "overrunning" | "failing";
  jobId: string;
  since: string;
  runningMs: number | null;
  typicalMs: number | null;
  failures: number;
  lastError: string | null;
}

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const str = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/** A defensive read: malformed rows drop, a malformed answer reads as nothing to show. */
export function readStuckTasks(value: unknown): StuckTask[] {
  const rows = (value as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row): StuckTask[] => {
    const r = row as Record<string, unknown>;
    const name = str(r.name), jobType = str(r.jobType), jobId = str(r.jobId);
    if (!name || !jobType || !jobId || (r.kind !== "overrunning" && r.kind !== "failing")) return [];
    return [{
      name,
      jobType,
      kind: r.kind,
      jobId,
      since: str(r.since) ?? "",
      runningMs: num(r.runningMs),
      typicalMs: num(r.typicalMs),
      failures: num(r.failures) ?? 0,
      lastError: str(r.lastError),
    }];
  });
}

/** "2 h 05 min", "12 min", "40 s" — a running time in words. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t("sn018.seconds", { count: seconds });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("sn018.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  return t("sn018.hours", { hours, minutes: String(minutes % 60).padStart(2, "0") });
}
