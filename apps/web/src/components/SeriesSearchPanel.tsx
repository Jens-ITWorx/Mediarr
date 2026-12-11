import { createRequestId } from "../lib/request-id.js";
import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, canOperate, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button, StateChip } from "./ui/index.js";
import { JobFeedback } from "./JobFeedback.js";
import { UiIcon } from "./UiIcon.js";
import { ConceptIcon } from "./ConceptIcon.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { requireAcquisitionAuthority } from "../lib/acquisition-action-authority.js";

import { parseSeriesSearchRequests, readSeriesSearchReceipt, requireSeriesSearchReceipt, type SeriesSearchRequest as SearchRequest } from "../lib/series-search-state.js";

const ACTIVE = ["pending", "syncing", "ready", "searching"];
const LABELS: Record<string, string> = {
  get pending() { return t("seriesSearchPanel.waitingForRecovery"); },
  get syncing() { return t("seriesSearchPanel.syncingEpisodes"); },
  get ready() { return t("seriesSearchPanel.waitingForSearch"); },
  get searching() { return t("seriesSearchPanel.preparingSearchJobs"); },
  get completed() { return t("seriesSearchPanel.searchJobsRegistered"); },
  get failed() { return t("seriesSearchPanel.searchPreparationFailed"); },
  get cancelled() { return t("seriesSearchPanel.cancelled"); },
};

export function SeriesSearchPanel({ seriesId }: { seriesId: string }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return <p role="status">{t("common.loading")}</p>;
  return <ScopedSeriesSearchPanel key={JSON.stringify([seriesId, ...scope, session.data?.user.role])} seriesId={seriesId} scope={scope} />;
}

function ScopedSeriesSearchPanel({ seriesId, scope }: { seriesId: string; scope: readonly [string, boolean] }) {
  const session = useSession();
  const qc = useQueryClient();
  const intentId = useRef<string | null>(null);
  const key = ["series-search-requests", seriesId, ...scope];
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope);
  const observe = useObserveMode();
  const mode = useRuntimeMode();
  const status = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      return parseSeriesSearchRequests(await api<unknown>(`/series/${seriesId}/search-requests`, { signal }));
    },
    retry: false,
    staleTime: 30_000,
    refetchInterval: (query) =>
      query.state.status === "error" ? false : query.state.data?.requests.some(
        (request) =>
          ACTIVE.includes(request.state) ||
          (request.counts.queued ?? 0) + (request.counts.running ?? 0) > 0
      )
        ? 2000
        : 15_000,
  });
  const allowed =
    canOperate(session.data?.user.role) &&
    observe.mutationsAllowed && mode.known && ["normal", "safe"].includes(mode.mode ?? "");
  const currentRequests = status.isSuccess ? status.data.requests : undefined;
  const active = currentRequests?.some((request) => ACTIVE.includes(request.state) || !Object.hasOwn(LABELS, request.state)) ?? true;
  const requireCurrentHistory = () => {
    const state = qc.getQueryState(key);
    if (state?.status !== "success" || state.isInvalidated || Date.now() < state.dataUpdatedAt || Date.now() - state.dataUpdatedAt >= 30_000)
      throw new Error(t("seriesSearchPanel.searchStatusUnavailable"));
  };
  const refresh = () => current() ? qc.invalidateQueries({ queryKey: key }) : Promise.resolve();
  const start = useMutation({
    mutationFn: async () => {
      if (!current()) throw new Error(t("mediaSearchActions.reviewCurrentState"));
      requireAcquisitionAuthority(qc, scope, true);
      requireCurrentHistory();
      if (!status.isSuccess || status.isFetching || active) throw new Error(t("seriesSearchPanel.searchStatusUnavailable"));
      intentId.current ??= createRequestId();
      const result = await api<unknown>(`/series/${seriesId}/search-requests`, {
        method: "POST",
        body: JSON.stringify({ requestId: intentId.current }),
      });
      const receiptId = readSeriesSearchReceipt(result);
      // A concurrent request can win the server's unique active-intent guard. Confirm the
      // adopted identity in this series' fresh history before ending our own intent.
      if (receiptId !== intentId.current) {
        if (!current()) throw new Error(t("mediaSearchActions.reviewCurrentState"));
        const refreshed = await status.refetch();
        if (!refreshed.isSuccess || !refreshed.data.requests.some(row => row.id === receiptId))
          throw new Error(t("mediaSearchActions.reviewCurrentState"));
      }
      return result;
    },
    onSuccess: () => {
      if (!current()) return;
      intentId.current = null;
    },
    onSettled: refresh,
  });
  const retry = useMutation({
    mutationFn: async (request: SearchRequest) => {
      if (!current()) throw new Error(t("mediaSearchActions.reviewCurrentState"));
      requireAcquisitionAuthority(qc, scope, true);
      requireCurrentHistory();
      if (!status.isSuccess || status.isFetching || active || !currentRequests?.some(row => row.id === request.id && row.updatedAt === request.updatedAt && row.state === "failed"))
        throw new Error(t("seriesSearchPanel.searchStatusUnavailable"));
      const result = await api<unknown>(`/series/${seriesId}/search-requests/${request.id}/retry`, {
        method: "POST",
        body: JSON.stringify({ expectedUpdatedAt: request.updatedAt }),
      });
      requireSeriesSearchReceipt(result, request.id);
      return result;
    },
    onSettled: refresh,
  });
  const pending = start.isPending || retry.isPending;
  const latest = currentRequests?.[0];
  return (
    <section aria-label={t("seriesSearchPanel.seriesSearch")} className="mt-4 min-w-0 border-y border-rule py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-ui font-semibold">{t("seriesSearchPanel.seriesSearch")}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            className="inline-flex items-center gap-2"
            disabled={!allowed || !status.isSuccess || status.isStale || status.isFetching || active || pending}
            onClick={() => start.mutate()}
          >
            <ConceptIcon concept="autoSearch" className="text-title" />{t("seriesSearchPanel.searchMissing")}</Button>
          <Button
            variant="ghost"
            className="grid w-11 place-items-center px-0 md:w-8"
            aria-label={t("seriesSearchPanel.refreshSeriesSearchStatus")}
            title={t("seriesSearchPanel.refreshSeriesSearchStatus")}
            disabled={status.isFetching}
            onClick={() => void status.refetch()}
          >
            <UiIcon name="refresh" className="text-title" />
          </Button>
        </div>
      </div>
      {status.isPending && (
        <p role="status" className="mt-2 text-meta text-ink-3">{t("seriesSearchPanel.checkingSearchStatus")}</p>
      )}
      {status.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">{t("seriesSearchPanel.searchStatusUnavailable")}</p>
      )}
      {[start.error, retry.error].filter(Boolean).map((error, index) => (
        <p key={index} role="alert" className="mt-2 text-meta text-danger">
          {error?.message}
        </p>
      ))}
      {latest && (
        <div className="mt-3 grid gap-2 text-meta">
          <div className="flex flex-wrap items-center gap-2" role="status" aria-live="polite">
            <StateChip tone={latest.state === "failed" ? "danger" : "info"}>
              {LABELS[latest.state] ?? t("seriesSearchPanel.unknownStatus")}
            </StateChip>
            <span className="text-ink-3">{formatDateTime(latest.createdAt)}</span>
            <span>{t("seriesSearchPanel.targetsRegistered", { registered: latest.registered })}</span>
          </div>
          <dl className="flex flex-wrap gap-x-4 gap-y-1">
            {Object.entries(latest.counts).map(([name, count]) => (
              <div key={name} className="flex gap-1">
                <dt className="text-ink-3">
                  {name === "succeeded" ? t("seriesSearchPanel.processedJobs") : t("seriesSearchPanel.jobs", { name })}
                </dt>
                <dd className="">{count}</dd>
              </div>
            ))}
          </dl>
          {latest.error && (
            <p role="alert" className="text-danger">
              {latest.error}
            </p>
          )}
          {latest.state === "failed" && (
            <Button
              variant="secondary"
              className="inline-flex w-fit items-center gap-2"
              disabled={!allowed || !status.isSuccess || status.isStale || status.isFetching || active || pending}
              onClick={() => retry.mutate(latest)}
            >
              <UiIcon name="replay" className="text-title" />{t("seriesSearchPanel.retryPreparation")}</Button>
          )}
          {(latest.state === "syncing" ? latest.syncJobId : latest.jobId) && (
            <JobFeedback
              jobId={(latest.state === "syncing" ? latest.syncJobId : latest.jobId)!}
              label={latest.state === "syncing" ? t("seriesSearchPanel.episodeSync") : t("seriesSearchPanel.searchPreparation")}
              refreshKey="series-search-requests"
              secondRefreshKey="series"
            />
          )}
        </div>
      )}
    </section>
  );
}
