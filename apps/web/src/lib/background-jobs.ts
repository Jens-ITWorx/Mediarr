/**
 * MA020: a search or import you started keeps reporting after you leave its page. A job whose
 * on-page feedback unmounts before it finished is handed to the shell, which keeps polling it and
 * shows a toast with the outcome. Entries are bound to the actor that started them, so a sign-out
 * or account switch never reports someone else's job.
 */
export const JOB_TERMINAL = ["succeeded", "failed", "cancelled"] as const;

export interface BackgroundJob {
  jobId: string;
  label: string;
  actor: string;
  refreshKeys: readonly string[];
}

let jobs: readonly BackgroundJob[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
/** At most this many jobs are followed in the background; older hand-overs drop off first. */
export const MAX_BACKGROUND_JOBS = 8;

export function handOverJob(job: BackgroundJob): void {
  if (!job.jobId || !job.actor) return;
  jobs = [...jobs.filter((entry) => entry.jobId !== job.jobId), job].slice(-MAX_BACKGROUND_JOBS);
  emit();
}

/** Back on a page that shows the job itself: stop following it in the background. */
export function reclaimJob(jobId: string): void {
  if (!jobs.some((entry) => entry.jobId === jobId)) return;
  jobs = jobs.filter((entry) => entry.jobId !== jobId);
  emit();
}

export function backgroundJobs(): readonly BackgroundJob[] {
  return jobs;
}

export function subscribeBackgroundJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Only the current actor's jobs; anything else is dropped rather than reported. */
export function jobsForActor(all: readonly BackgroundJob[], actor: string | null): BackgroundJob[] {
  return actor ? all.filter((entry) => entry.actor === actor) : [];
}

export function isTerminalJobStatus(status: string | null | undefined): boolean {
  return (JOB_TERMINAL as readonly string[]).includes(status ?? "");
}

/**
 * The toast for a finished job, or null while it still runs. An unknown status is never reported as
 * success: only "succeeded" reads as done.
 */
export function backgroundJobToast(
  status: string | null | undefined
): { tone: "success" | "info" | "danger"; key: "jobFeedback.background.succeeded" | "jobFeedback.background.failed" | "jobFeedback.background.cancelled" } | null {
  if (status === "succeeded") return { tone: "success", key: "jobFeedback.background.succeeded" };
  if (status === "failed") return { tone: "danger", key: "jobFeedback.background.failed" };
  if (status === "cancelled") return { tone: "info", key: "jobFeedback.background.cancelled" };
  return null;
}

/** Test seam: forget every followed job. */
export function resetBackgroundJobs(): void {
  jobs = [];
  emit();
}
