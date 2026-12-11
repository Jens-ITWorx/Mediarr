import { QueryErrorState } from "./ui/index.js";
import { useEffect, useState } from "react";
import { notifyManager, useQuery, useQueryClient } from "@tanstack/react-query";
import type { JobListResponse } from "@mediarr/contracts";
import { API_V1 } from "@mediarr/contracts/core";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  cachedJobStatus,
  createLiveBatcher,
  createTrailingCoalescer,
  isProgressOnlyActivityEvent,
  JobStatusTracker,
  openLiveEventStream,
  parseJobChange,
  patchRecentJobProgress,
  type LiveJobChange,
} from "../lib/live-updates.js";
import { formatDateTime } from "../lib/format.js";
import { tabTitleNotifier } from "../lib/tab-title.js";
import { t } from "../i18n/messages.js";
import { jobTypeLabel } from "../lib/held-back.js";
import { statusLabel } from "../lib/status-catalog.js";
import { LedgerRow, SectionLabel, StateChip, type StateTone } from "./ui/index.js";

const JOB_TONE: Record<string, StateTone> = {
  queued: "neutral",
  running: "info",
  succeeded: "success",
  failed: "danger",
  cancelled: "neutral",
};

/** Live jobs ledger fed by SSE — the seed of M12's Activity Center. */
export function ActivityFeed() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return null;
  return <ScopedActivityFeed key={JSON.stringify(scope)} scope={scope} />;
}

function ScopedActivityFeed({ scope }: { scope: readonly [string, boolean] }) {
  const [actor, adult] = scope;
  const qc = useQueryClient();
  const jobs = useQuery({
    queryKey: ["jobs-recent", actor, adult],
    queryFn: ({ signal }) => api<JobListResponse>("/jobs?limit=8", { signal }),
  });
  const [liveCount, setLiveCount] = useState(0);

  useEffect(() => {
    let active = true;
    const key = ["jobs-recent", actor, adult];
    const current = () => active && isCurrentMixedReadScope(qc, [actor, adult]);
    // Audit W1: progress ticks are patched into the cache; only status changes refetch, and at
    // most once per coalescing window. Download queries are refreshed by their own pages.
    const refresh = createTrailingCoalescer(() => {
      if (current()) void qc.invalidateQueries({ queryKey: key, exact: true });
    });
    const tracker = new JobStatusTracker();
    // MA029: a burst of live events renders once per batch window, not once per event.
    let seq = 0;
    const batch = createLiveBatcher<LiveJobChange | null>(
      (changes, count) => {
        if (!current()) return;
        notifyManager.batch(() => {
          for (const change of changes) if (change) patchRecentJobProgress(qc, change, key);
        });
        setLiveCount((n) => n + count);
      },
      (change) => (change ? `job:${change.jobId}` : `event:${(seq += 1)}`)
    );
    const onJob = (event: MessageEvent): void => {
      if (!current()) return;
      const change = parseJobChange(event.data);
      if (!change) {
        batch.push(null);
        return;
      }
      if (tracker.classify(change, cachedJobStatus(qc, change.jobId, key)) === "progress") {
        batch.push(change);
      } else {
        batch.push(null);
        refresh.schedule();
      }
    };
    const onActivity = (event: MessageEvent): void => {
      if (!current()) return;
      tabTitleNotifier()?.note(event.data);
      batch.push(null);
      if (!isProgressOnlyActivityEvent(event.data)) refresh.schedule();
    };
    // reconnect with backoff: a server-side close (session check, backpressure, 429 stream cap)
    // must not end the Home feed for good
    const close = openLiveEventStream(
      `${API_V1}/events/stream`,
      { job: onJob, activity: onActivity },
      () => { if (current()) refresh.schedule(); }
    );
    return () => {
      active = false;
      refresh.cancel();
      batch.cancel();
      close();
    };
  }, [qc, actor, adult]);

  return (
    <section>
      <SectionLabel trailing={liveCount > 0 ? t("home.activity.liveUpdates", { count: liveCount }) : undefined}>
        {t("home.activity.title")}
      </SectionLabel>
      {jobs.isPending ? (
        <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
      ) : jobs.isError || !jobs.data ? (
        <QueryErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />
      ) : jobs.data.jobs.length === 0 ? (
        <p className="py-3 text-sm text-ink-3">{t("home.activity.empty")}</p>
      ) : (
        jobs.data.jobs.map((job) => (
          <LedgerRow
            key={job.id}
            state={<StateChip tone={JOB_TONE[job.status] ?? "neutral"}>{job.status}</StateChip>}
            metrics={formatDateTime(job.queuedAt)}
          >
            <p className="truncate text-ui">{jobTypeLabel(job.type)}</p>
            {job.phase && <p className="truncate text-meta text-ink-3">{statusLabel(jobTypeLabel(job.phase))}</p>}
          </LedgerRow>
        ))
      )}
    </section>
  );
}
