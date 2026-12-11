import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { UiIcon } from "./UiIcon.js";
import { jobSteps, recordJobPhase } from "../lib/job-steps.js";
import { api } from "../lib/api.js";
import { Button, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { jobTypeLabel } from "../lib/held-back.js";
import { statusLabel } from "../lib/status-catalog.js";
import { useSession } from "../auth.js";
import { toast } from "./ToastHost.js";
import {
  backgroundJobToast,
  backgroundJobs,
  handOverJob,
  isTerminalJobStatus,
  jobsForActor,
  reclaimJob,
  subscribeBackgroundJobs,
} from "../lib/background-jobs.js";

/**
 * MA020: the shell keeps following jobs whose page you left and reports each outcome once with a
 * toast. Polling is bounded (every 3 s, at most a few jobs) and stops on a read error.
 */
export function BackgroundJobWatcher() {
  const qc = useQueryClient();
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const all = useSyncExternalStore(subscribeBackgroundJobs, backgroundJobs, backgroundJobs);
  const mine = jobsForActor(all, actor);
  // a job of another actor (after sign-out or an account switch) is dropped, never reported
  useEffect(() => {
    for (const job of all) if (job.actor !== actor) reclaimJob(job.jobId);
  }, [all, actor]);
  const results = useQueries({
    queries: mine.map((job) => ({
      queryKey: ["job-feedback", job.jobId],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<{ status: string }>(`/jobs/${job.jobId}`, { signal }),
      refetchInterval: (query: { state: { data?: { status?: string } | undefined; status: string } }) =>
        query.state.status === "error" || isTerminalJobStatus(query.state.data?.status) ? (false as const) : 3000,
      retry: false,
    })),
  });
  const statuses = results.map((result) => result.data?.status ?? (result.isError ? "error" : "")).join("|");
  useEffect(() => {
    mine.forEach((job, index) => {
      const result = results[index];
      if (!result) return;
      if (result.isError) {
        reclaimJob(job.jobId);
        return;
      }
      const outcome = backgroundJobToast(result.data?.status);
      if (!outcome) return;
      reclaimJob(job.jobId);
      for (const key of job.refreshKeys) void qc.invalidateQueries({ queryKey: [key] });
      toast({ title: t(outcome.key, { label: jobTypeLabel(job.label) }), tone: outcome.tone });
    });
    // `statuses` captures every result change that matters here
  }, [statuses]);
  return null;
}

const TERMINAL = ["succeeded", "failed", "cancelled"];

/**
 * Poll every 2 s while the job is live; stop once it is terminal, and stop on a read error (audit
 * W18) — the operator gets an explicit "Retry status" instead of an endless failing poll.
 */
export function jobFeedbackRefetchInterval(query: {
  state: { data?: { status?: string } | undefined; status: string };
}): number | false {
  if (query.state.status === "error") return false;
  return TERMINAL.includes(query.state.data?.status ?? "") ? false : 2000;
}

/** Observe the durable job, refreshing its result only after it actually finishes. */
export function JobFeedback({
  jobId,
  label,
  refreshKey,
  secondRefreshKey,
}: {
  jobId: string;
  label: string;
  refreshKey: string;
  secondRefreshKey?: string;
}) {
  const qc = useQueryClient();
  const job = useQuery({
    queryKey: ["job-feedback", jobId],
    queryFn: () =>
      api<{ status: string; phase: string | null; error: { message?: string } | null }>(
        `/jobs/${jobId}`
      ),
    refetchInterval: jobFeedbackRefetchInterval,
  });
  // VI091: the phases seen so far become a checklist
  const [seen, setSeen] = useState<string[]>([]);
  const phase = job.data?.phase ?? null;
  useEffect(() => {
    setSeen((previous) => recordJobPhase(previous, phase));
  }, [phase]);
  useEffect(() => {
    if (TERMINAL.includes(job.data?.status ?? "")) {
      void qc.invalidateQueries({ queryKey: [refreshKey] });
      if (secondRefreshKey) void qc.invalidateQueries({ queryKey: [secondRefreshKey] });
    }
  }, [job.data?.status, jobId, qc, refreshKey, secondRefreshKey]);
  // MA020: leaving the page before the job finished hands it to the shell, which reports the outcome
  const latestStatus = useRef<string | undefined>(undefined);
  latestStatus.current = job.data?.status;
  useEffect(() => {
    reclaimJob(jobId);
    return () => {
      if (isTerminalJobStatus(latestStatus.current)) return;
      const actor = qc.getQueryData<{ user?: { id?: string } } | null>(["session"])?.user?.id;
      if (actor) handOverJob({ jobId, label, actor, refreshKeys: secondRefreshKey ? [refreshKey, secondRefreshKey] : [refreshKey] });
    };
  }, [jobId, label, qc, refreshKey, secondRefreshKey]);
  return (
    <div className="my-3 border-l-2 border-info pl-3 text-sm" role="status" aria-live="polite">
      <span className="mr-2">{jobTypeLabel(label)}</span>
      <StateChip
        tone={
          job.data?.status === "failed"
            ? "danger"
            : job.data?.status === "succeeded"
              ? "success"
              : "info"
        }
      >
        {job.isError ? t("jobFeedback.statusUnavailable") : (job.data?.status ?? t("jobFeedback.checking"))}
      </StateChip>
      {seen.length > 0 && (
        <ol aria-label={t("vi091.steps")} className="mt-1 grid gap-0.5">
          {jobSteps(seen, job.data?.status).map((step) => (
            <li key={step.phase} className={`flex items-center gap-1.5 ${step.state === "done" ? "text-ink-2" : step.state === "failed" ? "text-danger" : "text-ink"}`}>
              <UiIcon
                name={step.state === "done" ? "check" : step.state === "failed" ? "close" : "progress_activity"}
                className={`text-meta ${step.state === "current" ? "animate-spin motion-reduce:animate-none" : ""}`}
              />
              <span>{statusLabel(jobTypeLabel(step.phase))}</span>
              <span className="sr-only">{t(`vi091.state.${step.state}`)}</span>
            </li>
          ))}
        </ol>
      )}
      {job.data?.error?.message && <p className="text-danger">{job.data.error.message}</p>}
      {job.isError && <Button onClick={() => void job.refetch()}>{t("jobFeedback.retryStatus")}</Button>}
    </div>
  );
}
