import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime, formatRelative } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  episodeCode,
  heldGrabsByClient,
  readFollowedPriority,
  readGlobalPauseReview,
  readHeldGrabs,
  summarizeGlobalPause,
  type GlobalPauseSummary,
} from "../lib/acquisition-opt-ins.js";
import type { DownloadGlobalPauseReview } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

/** Admin-only queue tools on the Downloads page (FE082 banner, FE101 global pause, FE012 suggestions). */
export function DownloadQueueTools({ scope }: { scope: readonly unknown[] }) {
  return (
    <div className="mt-6 space-y-3">
      <HeldGrabsBanner scope={scope} />
      <GlobalDownloadPause />
      <FollowedPriorityPanel />
    </div>
  );
}

/** FE082: grabs Mediarr is holding because their client did not answer. */
function HeldGrabsBanner({ scope }: { scope: readonly unknown[] }) {
  const held = useQuery({
    queryKey: ["held-grabs", ...scope],
    queryFn: async ({ signal }) => readHeldGrabs(await api<unknown>("/downloads/held-grabs", { signal })),
    refetchInterval: 60_000,
  });
  if (!held.isSuccess || held.data.held.length === 0) return null;
  const groups = heldGrabsByClient(held.data.held);
  return (
    <section role="status" aria-label={t("heldGrabs.region")} className="rounded-control border border-warning/50 bg-warning/10 px-3 py-2 text-meta">
      <p className="font-medium text-ink">{t("heldGrabs.title", { count: held.data.held.length })}</p>
      <ul className="mt-1 space-y-0.5">
        {groups.map((group) => (
          <li key={group.clientId}>
            {t("heldGrabs.client", { name: group.clientName ?? t("heldGrabs.unknownClient"), count: group.count, since: formatDateTime(group.since) })}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-ink-2">{t("heldGrabs.explain")}</p>
      {!held.data.enabled && <p className="mt-1 text-ink-2">{t("heldGrabs.switchedOff")}</p>}
    </section>
  );
}

/** FE101: one reviewed pause/resume over every active download, through the per-download path. */
function GlobalDownloadPause() {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const [summary, setSummary] = useState<GlobalPauseSummary | null>(null);
  const load = useMutation({
    mutationFn: async (action: "pause" | "resume") =>
      readGlobalPauseReview(await api<unknown>(`/downloads/pause-all?action=${action}`), action),
  });
  const apply = useMutation({
    mutationFn: async (current: DownloadGlobalPauseReview) => {
      const items = current.items.map(({ grabId, snapshot, reviewedAt }) => ({ grabId, snapshot, reviewedAt }));
      const result = await api<unknown>("/downloads/pause-all", { method: "POST", body: JSON.stringify({ action: current.action, items }) });
      return summarizeGlobalPause(result, current.action, items.map((item) => item.grabId));
    },
    onSuccess: (data) => {
      setSummary(data);
      load.reset();
      void qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
  // Only the latest successful review is actionable. A new review replaces it even if it fails.
  const review = load.isSuccess ? load.data : null;
  const startReview = (action: "pause" | "resume") => {
    setSummary(null);
    apply.reset();
    load.mutate(action);
  };
  const cancelReview = () => {
    apply.reset();
    load.reset();
  };
  const blocked = !observe.mutationsAllowed;
  return (
    <section aria-labelledby="global-pause-heading" className="border-t border-rule py-4 text-meta">
      <h2 id="global-pause-heading" className="text-ui font-semibold">{t("globalPause.title")}</h2>
      <p className="text-ink-2">{t("globalPause.explain")}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="secondary" disabled={load.isPending || apply.isPending} onClick={() => startReview("pause")}>{t("globalPause.reviewPause")}</Button>
        <Button variant="secondary" disabled={load.isPending || apply.isPending} onClick={() => startReview("resume")}>{t("globalPause.reviewResume")}</Button>
      </div>
      {load.isPending && <p role="status" className="mt-2">{t("globalPause.reviewing")}</p>}
      {load.isError && <QueryErrorState error={load.error} code="GLOBAL-PAUSE" />}
      {review && (
        <div className="mt-2 space-y-1">
          <p>{t(review.action === "pause" ? "globalPause.willPause" : "globalPause.willResume", { count: review.items.length })}</p>
          {review.notApplicable > 0 && <p className="text-ink-2">{t("globalPause.notApplicable", { count: review.notApplicable })}</p>}
          {review.truncated && <p className="text-ink-2">{t("globalPause.truncated")}</p>}
          {review.items.length > 0 && (
            <ul aria-label={t("globalPause.listLabel")} className="max-h-40 overflow-auto text-ink-2">
              {review.items.map((item) => <li key={item.grabId} className="truncate">{item.title}</li>)}
            </ul>
          )}
          <p className="text-ink-2">{t("globalPause.windowHint")}</p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={blocked || apply.isPending || review.items.length === 0} onClick={() => apply.mutate(review)}>
              {t(review.action === "pause" ? "globalPause.confirmPause" : "globalPause.confirmResume", { count: review.items.length })}
            </Button>
            <Button variant="ghost" disabled={apply.isPending} onClick={cancelReview}>{t("globalPause.cancel")}</Button>
          </div>
          {blocked && <p>{t("globalPause.observeBlocked")}</p>}
        </div>
      )}
      {apply.isPending && <p role="status" className="mt-2">{t("globalPause.applying")}</p>}
      {apply.isError && <p role="alert" className="mt-2 text-danger">{apply.error instanceof Error ? apply.error.message : t("globalPause.failed")}</p>}
      {summary && (
        <p role="status" className="mt-2">
          {t("globalPause.result", { confirmed: summary.confirmed, unconfirmed: summary.unconfirmed, changed: summary.changed, notAttempted: summary.notAttempted })}
        </p>
      )}
    </section>
  );
}

/** FE012: read-only "what you follow first" suggestions; each one uses the guarded "download first" route. */
function FollowedPriorityPanel() {
  const [open, setOpen] = useState(false);
  const observe = useObserveMode();
  const priority = useQuery({
    queryKey: ["followed-priority"],
    queryFn: async ({ signal }) => readFollowedPriority(await api<unknown>("/downloads/followed-priority", { signal })),
    enabled: open,
  });
  const [done, setDone] = useState<Set<string>>(new Set());
  const first = useMutation({
    mutationFn: async (row: { grabId: string; downloadClientId: string; externalClientJobId: string }) => {
      await api(`/download-clients/${encodeURIComponent(row.downloadClientId)}/jobs/${encodeURIComponent(row.externalClientJobId)}/priority`, {
        method: "POST", body: JSON.stringify({ priority: "top" }),
      });
      return row.grabId;
    },
    onSuccess: (grabId) => setDone((current) => new Set(current).add(grabId)),
  });
  const blocked = !observe.mutationsAllowed;
  return (
    <section aria-labelledby="followed-priority-heading" className="border-t border-rule py-4 text-meta">
      <h2 id="followed-priority-heading" className="text-ui font-semibold">{t("followedPriority.title")}</h2>
      <p className="text-ink-2">{t("followedPriority.explain")}</p>
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {t(open ? "followedPriority.hide" : "followedPriority.show")}
      </Button>
      {open && (priority.isPending ? <p role="status">{t("common.loading")}</p> : priority.isError ? (
        <QueryErrorState error={priority.error} onRetry={() => void priority.refetch()} code="FOLLOWED-PRIORITY" />
      ) : (
        <div className="mt-1 space-y-1">
          {priority.data.suggestions.length === 0 ? <p>{t("followedPriority.none", { days: priority.data.recentDays })}</p> : (
            <ul aria-label={t("followedPriority.listLabel")} className="space-y-1">
              {priority.data.suggestions.map((row) => (
                <li key={row.grabId} className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">
                    {row.seriesTitle} {episodeCode(row.season, row.episode)} · {t("followedPriority.watched", { when: formatRelative(row.lastPlayedAt) })}
                  </span>
                  {done.has(row.grabId) ? <span role="status" className="text-success">{t("downloadFirst.done")}</span> : (
                    <Button variant="secondary" disabled={blocked || first.isPending}
                      aria-label={t("downloadFirst.for", { title: `${row.seriesTitle} ${episodeCode(row.season, row.episode)}` })}
                      onClick={() => first.mutate(row)}>{t("downloadFirst.action")}</Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {priority.data.backfill > 0 && <p className="text-ink-2">{t("followedPriority.backfill", { count: priority.data.backfill })}</p>}
          {blocked && <p>{t("followedPriority.observeBlocked")}</p>}
          {first.isError && <p role="alert" className="text-danger">{first.error instanceof Error ? first.error.message : t("downloadFirst.failed")}</p>}
        </div>
      ))}
    </section>
  );
}
