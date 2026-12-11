import { failureText } from "../lib/connection.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useObserveMode } from "../lib/observe-mode.js";
import { lastRunAt, TASK_TARGET } from "../lib/palette-tasks.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { formatClockTime, formatDateTime, formatRecent } from "../lib/format.js";
import { dayRuns, localDayBounds, type ScheduleEntryView } from "../lib/schedule-day.js";
import { Button, StateChip } from "./ui/index.js";
import { jobTypeLabel } from "../lib/held-back.js";

/** SN043: Run now asks the Job Engine (via the schedule) to start the task; Observe refuses it, said in words. */
function RunNow({ name, enabled }: { name: string; enabled: boolean }) {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const run = useMutation({
    mutationFn: () => api<{ requestedAt: string }>(`/system/schedules/${encodeURIComponent(name)}/run`, { method: "POST" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["system", "schedules"] }),
  });
  if (!enabled) return null;
  const blocked = observe.data?.observe === true;
  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <Button variant="ghost" disabled={blocked || run.isPending} onClick={() => run.mutate()}>
        {run.isPending ? t("sn043.starting") : t("sn043.runNow")}
      </Button>
      {blocked && <span className="text-meta text-ink-3">{t("sn043.blockedObserve")}</span>}
      {run.isSuccess && <span role="status" className="text-meta text-success">{t("sn043.requested")}</span>}
      {run.isError && <div role="alert"><p className="text-danger">{failureText(run.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{run.error.message}</pre></details></div>}
    </div>
  );
}

function Timeline() {
  const schedules = useQuery({
    queryKey: ["system", "schedules"],
    queryFn: ({ signal }) => api<{ schedules: ScheduleEntryView[] }>("/system/schedules", { signal }),
    refetchInterval: 60_000,
  });
  if (schedules.isPending) return <p className="mt-2 text-meta text-ink-3">{t("common.loading")}</p>;
  if (schedules.isError)
    return (
      <div role="alert" className="mt-2 text-meta text-danger">
        <p>{t("scheduleTimeline.error", { message: failureText(schedules.error) })}</p>
        <Button onClick={() => void schedules.refetch()}>{t("common.retry")}</Button>
        <details className="mt-1 text-meta text-ink-3">
          <summary className="cursor-pointer">{t("pageCrash.details")}</summary>
          <pre className="mt-1 whitespace-pre-wrap break-words">{schedules.error.message}</pre>
        </details>
      </div>
    );
  const now = new Date();
  const { start, end } = localDayBounds(now);
  const nowFraction = (now.getTime() - start) / (end - start);
  if (schedules.data.schedules.length === 0)
    return <p className="mt-2 text-meta text-ink-3">{t("scheduleTimeline.none")}</p>;
  return (
    <ul className="mt-3 grid gap-3">
      {schedules.data.schedules.map((entry) => {
        const runs = dayRuns(entry, start, end);
        return (
          <li key={entry.name} className="grid gap-1">
            <div className="flex flex-wrap items-center justify-between gap-2 text-meta">
              <span className="font-medium text-ink">{jobTypeLabel(entry.jobType)}</span>
              <div className="flex flex-wrap items-center gap-2 text-ink-3">
                {!entry.enabled && <StateChip tone="neutral">{t("scheduleTimeline.disabled")}</StateChip>}
                {runs.failing && <StateChip tone="danger">{t("scheduleTimeline.lastFailed")}</StateChip>}
                {entry.enabled && entry.nextRunAt && (
                  <span>{t("scheduleTimeline.next", { time: formatClockTime(entry.nextRunAt) })}</span>
                )}
                <span>
                  {entry.lastSucceededAt
                    ? t("scheduleTimeline.lastOk", { when: formatDateTime(entry.lastSucceededAt) })
                    : t("scheduleTimeline.neverOk")}
                </span>
                {lastRunAt(entry) && <span>{t("sn043.lastRun", { age: formatRecent(lastRunAt(entry)!) })}</span>}
                <RunNow name={entry.name} enabled={entry.enabled} />
              </div>
            </div>
            <div
              className="relative h-3 rounded-control bg-interactive"
              role="img"
              aria-label={t("scheduleTimeline.runsToday", { count: runs.marks.length })}
            >
              {runs.marks.map((mark) => (
                <span
                  key={mark}
                  className={`absolute top-0 h-3 w-0.5 ${runs.failing ? "bg-danger" : "bg-info"}`}
                  style={{ left: `${(mark * 100).toFixed(2)}%` }}
                />
              ))}
              <span className="absolute -top-0.5 h-4 w-px bg-ink" style={{ left: `${(nowFraction * 100).toFixed(2)}%` }} />
            </div>
            {runs.frequent && <p className="text-meta text-ink-3">{t("scheduleTimeline.frequent")}</p>}
          </li>
        );
      })}
    </ul>
  );
}

/** FE016: today's recurring tasks on one time line, read only when opened. */
export function ScheduleTimeline() {
  // SN043: the palette links here (#schedule-timeline); arriving that way opens the list
  const target = TASK_TARGET.slice(TASK_TARGET.indexOf("#"));
  const [open, setOpen] = useState(() => typeof window !== "undefined" && window.location.hash === target);
  return (
    <details id={target.slice(1)} open={open} className="mt-3 scroll-mt-24 rounded-panel border border-rule bg-raised p-4" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-medium text-ink">{t("scheduleTimeline.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("scheduleTimeline.hint")}</p>
      {open && <Timeline />}
    </details>
  );
}
