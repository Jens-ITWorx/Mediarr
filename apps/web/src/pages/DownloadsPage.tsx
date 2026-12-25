import { ReleaseFilePicker } from "../components/ReleaseFileDrop.js";
import { DownloadReadinessFacts } from "../components/DownloadReadinessFacts.js";
import { withReadableQueryData, isReadAccessRefusal, canRetainCachedQueryData } from "../lib/cached-read.js";
import { SwipeReveal } from "../components/SwipeReveal.js";
import { selectedRow, useTabletSplit } from "../lib/tablet-split.js";
import { DownloadPauseControls } from "../components/DownloadPauseControls.js";
import { DownloadRemoveControl } from "../components/DownloadRemoveControl.js";
import { canRemoveFromClient } from "../lib/download-removal.js";
import { DownloadQueueTools } from "../components/DownloadQueueTools.js";
import { Link } from "@tanstack/react-router";
import { ClientThroughput } from "../components/ClientThroughput.js";
import type { DownloadListResponse, ObservedJob, ObservedResponse, ClientHealth, ClientRow } from "@mediarr/contracts/list-responses";
import { ClientSpeedMode } from "../components/ClientSpeedMode.js";
import { jobSchema } from "@mediarr/contracts";
import { useEffect, useRef, useState } from "react";
import { finishedDuringVisit, justInRows } from "../lib/download-just-in.js";
import { UiIcon } from "../components/UiIcon.js";
import { AskAdminButton, PermissionRequestsPanel } from "../components/PermissionRequests.js";
import { canAskAdmin } from "../lib/permission-requests.js";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatClockTime, formatDateTime, formatNumber, formatRelative } from "../lib/format.js";
import { overallTransferPercent, useDocumentCount } from "../lib/document-title.js";
import { transferStalls } from "../lib/stall.js";
import { t } from "../i18n/messages.js";
import { clientErrorLabel } from "../lib/operator-copy.js";
import {
  Button,
  ExactTime,
  LedgerRow,
  PageHeader,
  PosterThumb,
  PosterCard,
  ReelMeter,
  SectionLabel,
  StateChip,
  TextInput,
  QueryErrorState,
  type StateTone,
} from "../components/ui/index.js";
import { TorrentControls } from "../components/TorrentControls.js";
import { QueueTakeOver } from "../components/QueueTakeOver.js";
import { canOfferTakeover } from "../lib/adoption-handoff.js";
import { clientSupportsJobControls, type ClientCapabilityView } from "../lib/client-job-controls.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { BlocklistGrabButton } from "../components/BlocklistPanel.js";
import { pollWhileActive } from "../lib/polling.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { useDebouncedValue } from "../lib/library-list.js";
import {
  downloadTimelineSearch,
  enabledFirst,
  grabTurnaround,
  observationSummary,
  importPhases,
  isStuckObserved,
  observedJobName,
  observedRemaining,
  releaseSourceText,
  seedGoalView,
  splitObservedJobs,
  stuckObservedSummary,
  transferBytesText,
  unknownProgressReason,
  upgradeView,
  type ImportPhaseState,
} from "../lib/download-rows.js";
import type { DownloadRow } from "@mediarr/contracts/list-responses";

/** OP032: a seeding row shows its ratio against the indexer's goal with a short bar. */
function seedGoal(row: DownloadRow) {
  const view = seedGoalView(row);
  if (!view) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-meta text-ink-3">
      {view.share > 0 && <ReelMeter value={view.share} segments={4} tone="seeding" label={view.text} />}
      <span>{view.text}</span>
    </span>
  );
}
/** OP035: an upgrade grab says which quality it replaces and which it brings. */
function UpgradeLine({ row }: { row: DownloadRow }) {
  const view = upgradeView(row);
  if (!view) return null;
  return (
    <p className="mt-0.5 text-meta text-ink-2">
      <span aria-hidden="true">{view.text}</span>
      <span className="sr-only">{view.label}</span>
    </p>
  );
}
import { MediaSearchActions } from "../components/MediaSearchActions.js";
import { frozenOrder } from "../lib/frozen-order.js";
import { clientPathBadge, type PathBadgeTone } from "../lib/client-path-badge.js";
import { failureText } from "../lib/failure-text.js";
import { failureText as connectionFailureText } from "../lib/connection.js";
import { useStations } from "../lib/pipeline-stations.js";
import { canDownloadFirst } from "../lib/download-first.js";
import { DuplicateGrabsNotice } from "../components/DuplicateGrabsNotice.js";
import { landingView, queueText, removalSafety, trackerProblem, type RemovalSafety } from "../lib/download-evidence.js";
import { clientSupportsCapability } from "../lib/client-job-controls.js";

const SAFETY_CLASS: Record<RemovalSafety["tone"], string> = {
  safe: "text-success",
  caution: "text-warning",
  unsafe: "text-danger",
  unknown: "text-ink-3",
};

/** OP039: under a seeding row, whether removing the torrent in the client keeps the library copy. */
function RemovalSafetyLine({ row }: { row: DownloadRow }) {
  const safety = removalSafety(row);
  if (!safety) return null;
  return (
    <p className={`mt-0.5 text-meta ${SAFETY_CLASS[safety.tone]}`}>
      <span className="font-medium">{t("downloadEvidence.removal.label")}:</span> {safety.text}
    </p>
  );
}

/** OP063: an imported row names the library path, size and how each file got there. */
function LandingList({ row }: { row: DownloadRow }) {
  const view = landingView(row);
  if (!view) return null;
  if (view.files.length === 0) return <p className="mt-0.5 text-meta text-ink-3">{t("downloadEvidence.landing.notRecorded")}</p>;
  return (
    <ul aria-label={t("downloadEvidence.landing.label")} className="mt-0.5 space-y-0.5 text-meta text-ink-3">
      {view.files.map((file) => (
        <li key={file.path} className="break-all">
          <span className="text-ink-2">{file.path}</span>
          {" · "}{file.size}{" · "}{file.mode}
          {!file.placed && <span className="text-warning">{" · "}{t("downloadEvidence.landing.notPlaced")}</span>}
        </li>
      ))}
      {view.more > 0 && <li>{t("downloadEvidence.landing.more", { count: view.more })}</li>}
    </ul>
  );
}

/** OP038: a tracker that no longer knows the torrent (or errors) makes the row a problem with a way out. */
function TrackerProblemNotice({ row, canReannounce, effectsDisabled, disabledReason }: {
  row: DownloadRow; canReannounce: boolean; effectsDisabled: boolean; disabledReason: string;
}) {
  const problem = trackerProblem(row);
  const reannounce = useMutation({
    mutationFn: () =>
      api(`/download-clients/${encodeURIComponent(row.downloadClientId!)}/jobs/${encodeURIComponent(row.externalClientJobId!)}/reannounce`, { method: "POST" }),
  });
  if (!problem) return null;
  const addressable = Boolean(row.downloadClientId && row.externalClientJobId);
  return (
    <div role="group" aria-label={t("downloadEvidence.tracker.label")} className="mt-1 rounded-control border border-warning/50 bg-warning/10 px-3 py-2 text-meta">
      <p className="font-medium text-warning">{t("downloadEvidence.tracker.label")}: <span className="break-words font-normal text-ink-2">{problem.message}</span></p>
      <p className="mt-0.5 text-ink-2">{problem.explanation}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {/* the component's own prop (the release name), not a native tooltip */}
        <BlocklistGrabButton {...{ grabId: row.id, title: row.title, disabled: effectsDisabled, resourceRef: row.resourceRef }} />
        {addressable && canReannounce && (
          <Button
            variant="secondary"
            aria-label={t("downloadEvidence.tracker.reannounceFor", { title: row.title })}
            disabled={effectsDisabled || reannounce.isPending}
            onClick={() => reannounce.mutate()}
          >
            {t("downloadEvidence.tracker.reannounce")}
          </Button>
        )}
        {addressable && canReannounce && effectsDisabled && <span className="text-ink-3">{disabledReason}</span>}
        {addressable && !canReannounce && problem.kind === "trackerError" && (
          <span className="text-ink-3">{t("downloadEvidence.tracker.reannounceUnavailable")}</span>
        )}
        {reannounce.isSuccess && <span role="status" className="text-success">{t("downloadEvidence.tracker.reannounced")}</span>}
        {reannounce.isError && <span role="alert" className="text-danger">{reannounce.error instanceof Error ? reannounce.error.message : String(reannounce.error)}</span>}
      </div>
    </div>
  );
}







const CLIENT_TONE: Record<ClientHealth["state"], StateTone> = { untested: "neutral", healthy: "success", failed: "blocked" };
const OBSERVED_TONE: Record<ObservedJob["state"], StateTone> = {
  queued: "info",
  downloading: "downloading",
  paused: "neutral",
  completed: "success",
  failed: "blocked",
};
const OWNERSHIP_TONE: Record<ObservedJob["ownership"], StateTone> = { mediarr: "success", donor: "info", unknown: "warning" };

function bytes(n: number | null): string {
  return n == null ? "—" : formatBytes(n);
}

/**
 * P0E — the observed queue and client health. This is the Shadow Observe view of "what is
 * downloading right now and who owns it": every job the enabled clients report, classified as
 * Mediarr-owned (a grab), donor-owned (Radarr/Sonarr/… category or label) or unknown. Read-only.
 */
function ObservedQueueSection({ isAdmin, scope }: { isAdmin: boolean; scope: readonly [string, boolean] }) {
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.downloads.sizeOrder");
  const qc = useQueryClient();
  const [ownership, setOwnership] = useState<"all" | ObservedJob["ownership"]>("all");
  const [stuckOnly, setStuckOnly] = useState(false);
  const [observationJobId, setObservationJobId] = useState<string | null>(null);
  const [refreshedJobId, setRefreshedJobId] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const clientsRead = useQuery({
    queryKey: ["download-clients", ...scope],
    queryFn: ({ signal }) => api<{ clients: ClientRow[] }>("/download-clients", { signal }),
    enabled: isAdmin,
    refetchInterval: 30_000,
  });
  const clients = withReadableQueryData(clientsRead);
  // OP052: a live queue scrolls on — "Load more (145 left)" appends the next 200 instead of paging
  const observed = useInfiniteQuery({
    queryKey: ["downloads-observed", ownership, sizeOrder, ...scope],
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => api<ObservedResponse>(`/download-clients/observed?ownership=${ownership}&limit=200${pageParam ? `&offset=${pageParam}` : ""}${sizeOrder === "default" ? "" : `&sort=size&order=${sizeOrder}`}`, { signal }),
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((sum, page) => sum + page.jobs.length, 0);
      return last.jobs.length > 0 && observedRemaining(last.total, loaded) > 0 ? loaded : undefined;
    },
    refetchInterval: 15_000,
  });
  const observedData = observed.data && (!observed.isError || canRetainCachedQueryData(observed.error))
    ? {
        ...observed.data.pages[0]!,
        total: observed.data.pages.at(-1)!.total,
        jobs: observed.data.pages.flatMap((page) => page.jobs),
      }
    : undefined;
  // OP052: the queue shrank under the loaded pages (jobs finished) — reload it from the top
  const queueShrank = Boolean(observedData && observedData.jobs.length > observedData.total);
  useEffect(() => {
    if (queueShrank && !observed.isFetching) void observed.refetch();
  }, [queueShrank, observed.isFetching, observed.refetch]);
  const observe = useMutation({
    mutationFn: () => api<{ jobId: string }>("/download-clients/observe", { method: "POST" }),
    onSuccess: (result) => {
      setRefreshedJobId(null);
      setRefreshFailed(false);
      setObservationJobId(result.jobId);
    },
  });
  const observationJob = useQuery({
    queryKey: ["download-observation-job", observationJobId, ...scope],
    queryFn: async ({ signal }) => jobSchema.parse(await api<unknown>(`/jobs/${encodeURIComponent(observationJobId!)}`, { signal })),
    enabled: isAdmin && Boolean(observationJobId),
    retry: false,
    refetchInterval: query => query.state.status === "error" ? false : !query.state.data || ["queued", "running"].includes(query.state.data.status) ? 1500 : false,
  });
  useEffect(() => {
    if (!isAdmin || !observationJobId || observationJob.data?.status !== "succeeded") return;
    let current = true;
    void Promise.all([
      qc.invalidateQueries({ queryKey: ["downloads-observed"] }, { throwOnError: true }),
      qc.invalidateQueries({ queryKey: ["download-clients"] }, { throwOnError: true }),
    ]).then(() => { if (current) { setRefreshedJobId(observationJobId); setRefreshFailed(false); } })
      .catch(() => { if (current) setRefreshFailed(true); });
    return () => { current = false; };
  }, [isAdmin, observationJobId, observationJob.data?.status, observationJob.dataUpdatedAt, qc]);
  const trackingUncertain = Boolean(observationJobId && (observationJob.isError || refreshFailed));
  const trackingActive = Boolean(observationJobId && (observationJob.isPending || ["queued", "running"].includes(observationJob.data?.status ?? "") || (observationJob.data?.status === "succeeded" && refreshedJobId !== observationJobId)));
  const offlineClient = (id: string): boolean =>
    isAdmin && clients.isSuccess && clients.data.clients.some((c) => c.id === id && c.enabled && c.health.state === "failed");
  const clientName = (id: string): string => (isAdmin && clients.isSuccess ? clients.data.clients.find((c) => c.id === id)?.name : undefined) ?? id.slice(0, 8);

  return (
    <>
      {isAdmin && <section className="mt-8">
        <SectionLabel trailing={clients.isSuccess ? String(clients.data.clients.length) : undefined}>{t("downloads.clients")}</SectionLabel>
        {clients.isSuccess && enabledFirst(clients.data.clients).enabled.map((c) => (
          <LedgerRow
            key={c.id}
            state={<StateChip tone={CLIENT_TONE[c.health.state]}>{t(`downloads.client.${c.health.state}` as never)}</StateChip>}
            metrics={
              <span className="flex flex-col items-end gap-0.5 text-meta text-ink-3">
                <ClientThroughput samples={c.throughput} />
                <span>
                {c.health.jobCount != null && t("downloadsPage.jobs", { jobCount: c.health.jobCount })}
                {c.health.lastTestAt ? formatDateTime(c.health.lastTestAt) : t("downloadsPage.neverTested")}
                </span>
              </span>
            }
          >
            <p className="truncate font-medium">
              {c.name} <span className="text-label uppercase text-ink-3">{c.kind}</span>
              {!c.enabled && <span className="ml-2 text-meta text-ink-3">{t("downloadsPage.disabled")}</span>}
            </p>
            <p className="truncate font-mono text-meta text-ink-3">
              {c.host}
              {c.port ? `:${c.port}` : ""}
              {c.category ? ` · ${c.category}` : ""}
              {c.health.version ? ` · ${c.health.version}` : ""}
            </p>
            {c.health.lastError && c.health.state === "failed" && (
              <div className="text-meta text-danger"><p>
                {clientErrorLabel(c.health.lastError)}{" "}
                <Link to="/settings" hash="download-clients" className="underline">
                  {t("ux.client.fix")}
                </Link>
              </p><details className="mt-1 text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{c.health.lastError}</pre></details></div>
            )}
            {c.health.state !== "healthy" && <ClientTestNow clientId={c.id} name={c.name} />}
            <ClientPathBadge client={c} />
            {c.capabilities?.supportsAlternativeSpeedLimits === true && <ClientSpeedMode clientId={c.id} name={c.name} readReady={clientsRead.isSuccess && clientsRead.fetchStatus === "idle"} />}
          </LedgerRow>
        ))}
        {/* OP058: switched-off clients wait together under one closed heading at the bottom */}
        {clients.isSuccess && enabledFirst(clients.data.clients).disabled.length > 0 && (
          <details className="mt-2 rounded-panel border border-rule">
            <summary className="cursor-pointer px-3 py-2 text-meta font-medium text-ink-2 hover:text-ink">
              {t("downloadsPage.disabledClients", { count: enabledFirst(clients.data.clients).disabled.length })}
            </summary>
            <ul className="px-3 pb-2">
              {enabledFirst(clients.data.clients).disabled.map((c) => (
                <li key={c.id} className="flex flex-wrap items-baseline gap-x-2 border-b border-rule py-1.5 text-meta last:border-b-0">
                  <span className="font-medium text-ink-2">{c.name}</span>
                  <span className="text-label uppercase text-ink-3">{c.kind}</span>
                  <span className="text-ink-3">{c.host}{c.port ? `:${c.port}` : ""}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>}

      <section className="mt-8">
        <SectionLabel trailing={observedData ? String(observedData.total) : undefined}>{t("downloads.observed")}</SectionLabel>
        <p className="py-1 text-ui text-ink-3">{t("downloads.observed.hint")}</p>
        {isAdmin && <p className="pb-1 text-meta text-ink-3">{t("takeOver.hint")}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <div className="chip-row-scroll flex max-w-full flex-wrap gap-1.5 text-meta" role="group" aria-label={t("downloads.ownership.label")}>
            {(["all", "mediarr", "donor", "unknown"] as const).map((o) => (
              <button
                key={o}
                type="button"
                aria-pressed={ownership === o}
                onClick={() => { setOwnership(o); }}
                className={`rounded-control px-2.5 py-1 ${
                  ownership === o ? "border border-accent/60 bg-accent-muted font-medium text-ink" : "border border-rule bg-raised text-ink-3 hover:border-accent/50 hover:text-ink"
                }`}
              >
                {t(`downloads.ownership.${o}` as never)}
                {o !== "all" && observedData?.counts.byOwnership[o] ? ` ${observedData.counts.byOwnership[o]}` : ""}
              </button>
            ))}
          </div>
          <Button onClick={() => observe.mutate()} disabled={!isAdmin || observe.isPending || trackingActive || trackingUncertain}>
            {t("downloads.observed.refresh")}
          </Button>
          <SizeSort label={t("downloadsPage.sortDownloads")} value={sizeOrder} onChange={value => setSizeOrder(value)} defaultLabel={t("residual.recently_seen_0cf1b2")} />
          {observationJobId && !trackingUncertain && <span className="text-meta text-ink-3" role="status">{refreshedJobId === observationJobId ? (
            // OP050: what the pass found per client, not only "completed"
            <>
              <span>{t("downloadsPage.observationCompleted")}</span>
              {isAdmin && clients.isSuccess && observationSummary(clients.data.clients) && (
                <span> · {observationSummary(clients.data.clients)}</span>
              )}
            </>
          ) :observationJob.data?.status === "queued" ? t("downloads.observed.queued") : trackingActive ? t("downloadsPage.observationRunning") : t("downloadsPage.observationJobFailed")}</span>}
          {observedData?.observedAt && (
            <span className="text-meta text-ink-3">
              {t("downloads.observed.lastObserved")} {formatDateTime(observedData!.observedAt)}
            </span>
          )}
        </div>
        {observe.isError && <p role="alert" className="py-2 text-sm text-danger">{t("downloadsPage.observationFailed")}</p>}
        {trackingUncertain && <div role="alert" className="py-2 text-sm text-danger">
          <p>{t("downloadsPage.observationTrackingFailed")}</p>
          <Button disabled={observationJob.isFetching} onClick={() => void observationJob.refetch()}>{t("downloadsPage.retryObservationProgress")}</Button>
        </div>}
        {isAdmin && clients.isError && <QueryErrorState error={clients.error} onRetry={() => void clients.refetch()} />}
        {observed.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : observed.isError && !observedData ? (
          <div>
          <p className="py-3 text-sm text-danger" role="alert">
            {observed.error instanceof Error ? observed.error.message : String(observed.error)}
          </p>
          <Button disabled={observed.isFetching} onClick={() => void observed.refetch()}>{t("downloadsPage.retryDownloads")}</Button>
          </div>
        ) : observedData!.jobs.length === 0 ? (
          <p className="py-3 text-sm text-ink-3">{t("downloads.observed.empty")}</p>
        ) : (
          <>
          {/* AU-G02: old paused or idle downloads in a client, counted and filterable */}
          {(() => {
            const stuck = stuckObservedSummary(observedData!.jobs, Date.now());
            return stuck.count > 0 ? (
              <p className="flex flex-wrap items-center gap-2 py-2 text-meta text-ink-2" role="status">
                <span>{t("downloadsPage.stuckSummary", { count: stuck.count, size: bytes(stuck.bytes) })}</span>
                <Button variant="ghost" aria-pressed={stuckOnly} onClick={() => setStuckOnly((value) => !value)}>
                  {t(stuckOnly ? "downloadsPage.stuckShowAll" : "downloadsPage.stuckShowOnly")}
                </Button>
              </p>
            ) : null;
          })()}
          <ObservedJobs jobs={stuckOnly ? observedData!.jobs.filter((job) => isStuckObserved(job, Date.now())) : observedData!.jobs} render={(j) => (
            <LedgerRow
              key={j.id}
              state={<StateChip tone={OBSERVED_TONE[j.state]}>{j.seeding ? t("downloadsPage.seeding") : j.state}</StateChip>}
              metrics={
                <div className="flex items-center gap-3">
                  <ReelMeter value={j.progress} tone={j.state === "completed" ? "success" : "downloading"} label={j.name} />
                  <span>{Math.round(j.progress * 100)}%</span>
                  <span className="text-meta text-ink-3">{bytes(j.sizeBytes)}</span>
                </div>
              }
            >
              <ObservedJobTitle name={j.name} firstSeenAt={j.firstSeenAt} />
              <p className="flex flex-wrap items-center gap-2 text-meta text-ink-3">
                <StateChip tone={OWNERSHIP_TONE[j.ownership]}>{t(`downloads.ownership.${j.ownership}` as never)}</StateChip>
                <span>{clientName(j.clientId)}</span>
                {j.category && j.ownership !== "unknown" && <span>· {j.category}</span>}
                {j.ratio != null && <span>{t("downloadsPage.ratio", { ratio: j.ratio.toFixed(2) })}</span>}
              </p>
              {/* OP047: opt-in takeover of an old app's download through the existing adoption review */}
              {canOfferTakeover(j, isAdmin) && (
                <QueueTakeOver observationId={j.id} name={j.name} />
              )}
              {/* OP049: why the owner is unknown, and where to connect that category to an app */}
              {j.ownership === "unknown" && (
                <p className="text-meta text-ink-3">
                  {j.category
                    ? t("downloadsPage.unknownOwnerCategory", { category: j.category })
                    : t("downloadsPage.unknownOwnerNoCategory")}{" "}
                  {isAdmin && (
                    <Link to="/settings" hash="download-clients" className="text-accent underline">
                      {t("downloadsPage.unknownOwnerLink")}
                    </Link>
                  )}
                </p>
              )}
              {/* OP057: a client that cannot be reached shows when its jobs were last seen, not stale progress as current */}
              {offlineClient(j.clientId) && (
                <p className="text-meta text-warning">
                  {t("downloadsPage.clientOfflineSeen", { time: formatDateTime(j.lastSeenAt) })}
                </p>
              )}
              {j.errorMessage && <p className="truncate text-meta text-danger">{j.errorMessage}</p>}
            </LedgerRow>
          )} />
          </>
        )}
        {observedData && observedData.total > 200 && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {observed.isFetchNextPageError ? (
              <span role="alert" className="flex flex-wrap items-center gap-2 text-meta text-danger">
                {observed.error instanceof Error ? observed.error.message : String(observed.error)}
                <Button disabled={observed.isFetchingNextPage} onClick={() => void observed.fetchNextPage()}>
                  {t("downloadsPage.retryDownloads")}
                </Button>
              </span>
            ) : observed.hasNextPage ? (
              <Button disabled={observed.isFetchingNextPage} onClick={() => void observed.fetchNextPage()}>
                {t("downloadsPage.loadMore", { count: observedRemaining(observedData.total, observedData.jobs.length) })}
              </Button>
            ) : (
              <span className="text-meta text-ink-3">{t("downloadsPage.allLoaded", { total: observedData.total })}</span>
            )}
          </div>
        )}
      </section>
    </>
  );
}

const TONE: Record<string, StateTone> = {
  pending: "info",
  dispatching: "info",
  dispatch_unknown: "warning",
  reconciliation_required: "blocked",
  sent: "info",
  downloading: "downloading",
  completed: "importing",
  imported: "success",
  failed: "blocked",
  abandoned: "neutral",
};

const PHASE_DOT: Record<ImportPhaseState, string> = {
  done: "bg-success border-success",
  active: "border-state-importing bg-state-importing/40",
  attention: "border-warning bg-warning",
  pending: "border-rule-strong bg-transparent",
};

/** VI014: downloaded, checked and imported as three dots that fill in turn, with the active phase named. */
function ImportPhaseSteps({ row }: { row: { status: string; importPlanned?: boolean | undefined } }) {
  const phases = importPhases(row);
  if (!phases) return null;
  const current = phases.find((phase) => phase.state === "active" || phase.state === "attention");
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-ink-2">
      <span className="inline-flex items-center gap-1" role="img" aria-label={phases.map((phase) => `${t(`downloadsPage.phase.${phase.key}`)}: ${t(`downloadsPage.phaseState.${phase.state}`)}`).join(", ")}>
        {phases.map((phase, index) => (
          <span key={phase.key} className="inline-flex items-center gap-1">
            {index > 0 && <span aria-hidden="true" className={`h-px w-3 ${phase.state === "pending" ? "bg-rule-strong" : "bg-success"}`} />}
            <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full border ${PHASE_DOT[phase.state]}`} />
          </span>
        ))}
      </span>
      {current && <span>{t(`downloadsPage.phaseNow.${current.key}${current.state === "attention" ? "Attention" : ""}` as never)}</span>}
    </p>
  );
}

export function DownloadsPage() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return <p role="status">{t("common.loading")}</p>;
  return <DownloadsContent key={JSON.stringify([...scope, session.data?.user.role])} scope={scope} />;
}

function DownloadsContent({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const [openControls, setOpenControls] = useState<string | null>(null);
  // MA118: on a phone a download is one compact card; its date, timeline and controls open on a tap.
  const [openDetails, setOpenDetails] = useState<ReadonlySet<string>>(() => new Set());
  const toggleDetails = (id: string) =>
    setOpenDetails((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const session = useSession();
  const observe = useObserveMode();
  const observing = observe.data?.observe === true;
  const isAdmin = session.data?.user.role === "admin";
  const [activeCursors, setActiveCursors] = useState<(string | null)[]>([null]);
  const [historyCursors, setHistoryCursors] = useState<(string | null)[]>([null]);
  const [historyInput, setHistoryInput] = useState("");
  const historySearch = useDebouncedValue(historyInput.trim(), 300);
  const activeCursor = activeCursors.at(-1) ?? null;
  const historyCursor = historyCursors.at(-1) ?? null;
  // OP031: the same client list the queue section reads (shared cache entry, no extra request)
  const clientCapabilitiesRead = useQuery({
    queryKey: ["download-clients", ...scope],
    queryFn: ({ signal }) => api<{ clients: ClientRow[] } & ClientCapabilityView>("/download-clients", { signal }),
    enabled: isAdmin,
    refetchInterval: 30_000,
  });
  const clientCapabilities = withReadableQueryData(clientCapabilitiesRead);
  const downloadsRead = useQuery({
    queryKey: ["downloads", "active", activeCursor, ...scope],
    queryFn: ({ signal }) => api<DownloadListResponse>(`/downloads?state=active&limit=50${activeCursor ? `&cursor=${encodeURIComponent(activeCursor)}` : ""}`, { signal }),
    refetchInterval: pollWhileActive<DownloadListResponse>(data => data.downloads.length > 0, 15_000),
  });
  const downloads = withReadableQueryData(downloadsRead);
  const historyQueryRead = useQuery({
    queryKey: ["downloads", "history", historySearch, historyCursor, ...scope],
    queryFn: ({ signal }) => api<DownloadListResponse>(`/downloads?state=history&limit=50&q=${encodeURIComponent(historySearch)}${historyCursor ? `&cursor=${encodeURIComponent(historyCursor)}` : ""}`, { signal }),
    refetchInterval: 60_000,
  });
  const historyQuery = withReadableQueryData(historyQueryRead);
  const accessRefused = isReadAccessRefusal(downloads.error) || isReadAccessRefusal(historyQuery.error);
  const effectsDisabled =
    accessRefused ||
    !isAdmin ||
    session.isPending ||
    session.isError ||
    observe.isPending ||
    observe.isError ||
    observing;
  const disabledReason =
    !isAdmin && !session.isPending && !session.isError
      ? t("downloadsPage.administratorAccessIsRequiredFor")
      : observing
        ? t("downloadsPage.shadowObserveIsActiveClient")
        : t("downloadsPage.runtimeAuthorizationAndEffectState");
  const active = downloads.data?.downloads ?? [];
  const history = historyQuery.data?.downloads ?? [];
  const split = useTabletSplit();
  const [sideId, setSideId] = useState<string | null>(null);
  const sideRow = split ? selectedRow(active, sideId) : null;
  // VI012: what finished during this visit lands in "Just in" with a short check animation
  const seenActive = useRef<Set<string> | null>(null);
  const activeIds = downloads.isSuccess && activeCursor === null ? downloads.data.downloads.map((row) => row.id).join("|") : null;
  useEffect(() => {
    if (activeIds === null) return;
    const current = new Set(activeIds ? activeIds.split("|") : []);
    const previous = seenActive.current;
    seenActive.current = new Set([...(previous ?? []), ...current]);
    // a download left the queue: read the history now instead of at the next minute
    if (previous && [...previous].some((id) => !current.has(id))) void historyQuery.refetch();
  }, [activeIds]);
  const justIn = historySearch === "" && historyCursor === null ? justInRows(history, Date.now()) : [];
  const currentActive = new Set(active.map((row) => row.id));
  const landed = new Set(finishedDuringVisit(seenActive.current, currentActive, justIn));
  // MA108: "(3) Downloads · Mediarr" while transfers are active
  useDocumentCount(downloads.isSuccess ? downloads.data.total : null, overallTransferPercent(active));

  // MA081: one download's detail (times, timeline, phases, controls): under its row, or beside the list on a tablet
  const waitingForImport =
    useStations().data?.stations.find((station) => station.id === "import")?.count ?? null;
  const downloadDetails = (d: DownloadRow) => (
    <>
      <DownloadReadinessFacts row={d} />
      <p className="flex flex-wrap gap-x-3 text-meta text-ink-3">
        {/* OP042: how long ago, with the exact time on hover */}
        <ExactTime at={d.grabbedAt}>
          {t("downloadsPage.grabbedAgo", { when: formatRelative(d.grabbedAt) })}
        </ExactTime>
        {/* OP045: which indexer delivered it and how old the release was */}
        {releaseSourceText(d) && <span>{releaseSourceText(d)}</span>}
        <Link to="/activity" search={downloadTimelineSearch(d)} className="text-accent hover:underline">{t("downloadsPage.timeline")}</Link>
      </p>
      <ImportPhaseSteps row={d} />
      {/* §27 — per-torrent controls need the client + job identity; without both there is
          nothing to address in the client, so the control simply is not offered. */}
      {/* OP031: a client without any per-job control does not get a button that leads nowhere */}
      {d.downloadClientId && d.externalClientJobId && clientSupportsJobControls(d.downloadClientId, clientCapabilities.data) !== false && (
        <div className="mt-2">
          <Button
            variant="secondary"
            onClick={() => setOpenControls(openControls === d.id ? null : d.id)}
            disabled={!isAdmin || session.isPending || session.isError}
            title={
              !isAdmin && !session.isPending && !session.isError
                ? t("downloadsPage.administratorAccessIsRequiredTo")
                : session.isPending || session.isError
                  ? t("downloadsPage.accountAuthorizationIsUnavailable")
                  : undefined
            }
          >
            {openControls === d.id ? t("downloadsPage.hideControls") : t("downloadsPage.filesSeeding")}
          </Button>
          {/* SN099: a member whose role blocks the controls can ask the administrator */}
          {canAskAdmin(session.data?.user.role) && (
            <span className="ml-2">
              <AskAdminButton action="downloads.controls" label={d.title} resourceRef={d.resourceRef} />
            </span>
          )}
          {openControls === d.id && (
            <div className="mt-2 rounded-control border border-rule p-3">
              <TorrentControls
                clientId={d.downloadClientId}
                externalId={d.externalClientJobId}
                observeActive={observing}
                effectsDisabled={effectsDisabled}
                disabledReason={disabledReason}
                librarySafety={removalSafety(d)}
                parentReady={() => [["downloads", "active", activeCursor, ...scope], ["downloads", "history", historySearch, historyCursor, ...scope]].some(key => { const state = qc.getQueryState<DownloadListResponse>(key); return state?.status === "success" && !state.isInvalidated && state.data?.downloads.some(row => row.id === d.id && row.downloadClientId === d.downloadClientId && row.externalClientJobId === d.externalClientJobId) === true; })}
              />
            </div>
          )}
        </div>
      )}
    </>
  );
  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("downloadsPage.transfersQueue")}
        title={t("downloads.title")}
        actions={<ReleaseFilePicker />}
        subtitle={t("downloadsPage.activeAcquisitionsObservedDownloadClient")}
      />
      <DuplicateGrabsNotice activeCount={downloads.isSuccess ? downloads.data.total : 0} scope={scope ?? []} />

      <section id="active" className="mt-8 scroll-mt-6">
        <SectionLabel trailing={downloads.isSuccess ? activeSummary(downloads.data.total, waitingForImport) : undefined}>{t("downloads.active")}</SectionLabel>
        {downloads.isError && downloads.data !== undefined && <QueryErrorState error={downloads.error} onRetry={() => void downloads.refetch()} />}
        {downloads.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : downloads.data === undefined ? (
          <QueryErrorState error={downloads.error} onRetry={() => void downloads.refetch()} />
        ) : active.length === 0 ? (
          <p className="py-3 text-sm text-ink-3">{t("downloads.active.empty")}</p>
        ) : (
          <div className={sideRow ? "grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-3" : ""}>
          <div className="min-w-0">
          {active.map((d) => {
            const stalledSince = transferStalls.observe(d.id, d.progress, d.status === "downloading", downloads.dataUpdatedAt);
            return (
            // OP044: on a phone, swipe left for the pause/resume control (same review and Observe block)
            <SwipeReveal key={d.id} label={d.title} actions={<DownloadPauseControls grabId={d.id} resourceRef={d.resourceRef} initiallyOpen />}>
            <LedgerRow
              fill={d.status === "downloading" ? d.progress : null}
              id={<PosterThumb posterUrl={d.posterUrl} resourceRef={d.resourceRef} />}
              state={<StateChip tone={trackerProblem(d) ? "warning" : (TONE[d.status] ?? "neutral")}>{d.status}</StateChip>}
              metrics={
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {/* OP125: place in the client queue and when it is expected to start */}
                  {queueText(d) && <span className="text-meta text-ink-3">{queueText(d)}</span>}
                  {d.progress != null && <span className={d.status === "downloading" ? "max-sm:hidden" : ""}><ReelMeter
                    value={d.progress ?? 0}
                    tone={d.status === "completed" ? "success" : "downloading"}
                    label={d.title}
                    stalled={stalledSince !== null}
                  /></span>}
                  {d.progress == null ? (
                    <span className="text-meta text-ink-3">{unknownProgressReason(d)}</span>
                  ) : (
                    <span>{`${Math.round(d.progress * 100)}%`}</span>
                  )}
                  {transferBytesText(d) && <span className="text-meta text-ink-3">{transferBytesText(d)}</span>}
                  {seedGoal(d)}
                  {stalledSince !== null && (
                    <span className="text-meta text-ink-3">{t("mav.download.stalledSince", { time: formatClockTime(stalledSince) })}</span>
                  )}
                </div>
              }
            >
              {d.resourceHref ? (
                <a href={d.resourceHref} className="block truncate font-medium hover:text-accent hover:underline">{d.title}</a>
              ) : (
                <p className="truncate font-medium">{d.title}</p>
              )}
              <UpgradeLine row={d} />
              {d.failureReason && <p className="mt-1 break-words text-meta text-warning">{failureText(d.failureReason)}</p>}
              <TrackerProblemNotice
                row={d}
                canReannounce={d.downloadClientId ? clientSupportsCapability(d.downloadClientId, clientCapabilities.data, "supportsReannounce") === true && isAdmin : false}
                effectsDisabled={effectsDisabled}
                disabledReason={disabledReason}
              />
              <RemovalSafetyLine row={d} />
              {/* OP028: one queued download ahead of the rest, where the client can reorder */}
              {canDownloadFirst(d, clientCapabilities.data) && (
                <DownloadFirstButton row={d} disabled={effectsDisabled} disabledReason={disabledReason} />
              )}
              {/* A stuck download can leave the client, with an optional block and new search */}
              {canRemoveFromClient(d.status) && <DownloadRemoveControl grabId={d.id} title={d.title} />}
              <Button
                variant="ghost"
                className={`-ml-3 mt-0.5 px-3 py-0.5 text-meta`}
                aria-expanded={split ? sideId === d.id : openDetails.has(d.id)}
                aria-label={t("downloadsPage.detailsFor", { title: d.title })}
                onClick={() => (split ? setSideId(sideId === d.id ? null : d.id) : toggleDetails(d.id))}
              >
                {t("downloadsPage.showDetails")} <span aria-hidden="true">{(split ? sideId === d.id : openDetails.has(d.id)) ? "▴" : "▾"}</span>
              </Button>
              {!split && openDetails.has(d.id) && downloadDetails(d)}
            </LedgerRow>
            </SwipeReveal>
            );
          })}
          </div>
          {sideRow && (
            <aside
              aria-label={t("tabletSplit.detailFor", { title: sideRow.title })}
              className="sticky top-[calc(var(--app-header-height,0px)+0.75rem)] max-h-[calc(100dvh-var(--app-header-height,0px)-var(--strip-height)-1.5rem)] overflow-y-auto rounded-panel border border-rule bg-raised p-4"
            >
              <div className="mb-2 flex items-start justify-between gap-2">
                <h2 className="min-w-0 break-words text-ui font-semibold">{sideRow.title}</h2>
                <Button variant="ghost" onClick={() => setSideId(null)}>{t("tabletSplit.close")}</Button>
              </div>
              {downloadDetails(sideRow)}
            </aside>
          )}
          </div>
        )}
        <DownloadPagination data={downloads.isSuccess ? downloads.data : undefined} busy={downloads.isFetching} cursors={activeCursors} onChange={setActiveCursors} />
      </section>

      {justIn.length > 0 && (
        <section id="just-in" aria-labelledby="just-in-heading" className="mt-8 scroll-mt-6">
          <SectionLabel trailing={String(justIn.length)}>
            <span id="just-in-heading">{t("downloadsJustIn.title")}</span>
          </SectionLabel>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {justIn.map((row) => (
              <li key={row.id} className={landed.has(row.id) ? "just-in-landed" : undefined}>
                <a
                  href={row.resourceHref ?? `/activity`}
                  className="group block rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <span className="relative block">
                    <PosterCard {...{ title: row.title }} subtitle={row.completedAt ? formatClockTime(row.completedAt) : null} posterUrl={row.posterUrl ?? null} />
                    <span aria-hidden="true" className="just-in-check absolute right-1.5 top-1.5 grid h-7 w-7 place-items-center rounded-full bg-success text-canvas shadow-e1">
                      <UiIcon name="check" className="text-ui" />
                    </span>
                  </span>
                </a>
                {landed.has(row.id) && <span className="sr-only" role="status">{t("downloadsJustIn.landed", { title: row.title })}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {isAdmin && !accessRefused && <DownloadQueueTools scope={scope ?? []} />}

      <ObservedQueueSection isAdmin={isAdmin} scope={scope} />

      {isAdmin && !accessRefused && <PermissionRequestsPanel disabled={effectsDisabled} disabledReason={disabledReason} />}

      <section id="history" className="mt-8 scroll-mt-6">
        <SectionLabel trailing={historyQuery.isSuccess ? String(historyQuery.data.total) : undefined}>{t("downloads.history")}</SectionLabel>
        <TextInput type="search" aria-label={t("downloadsPage.searchHistory")} placeholder={t("downloadsPage.searchHistory")} value={historyInput} onChange={event => { setHistoryInput(event.target.value); setHistoryCursors([null]); }} />
        {historyQuery.isError && historyQuery.data !== undefined && <QueryErrorState error={historyQuery.error} onRetry={() => void historyQuery.refetch()} />}
        {historyQuery.isPending ? <p role="status" className="py-3 text-sm text-ink-3">{t("common.loading")}</p> : historyQuery.data === undefined ? <QueryErrorState error={historyQuery.error} onRetry={() => void historyQuery.refetch()} /> : history.length === 0 ? (
          <p className="py-3 text-sm text-ink-3">{t("downloads.history.empty")}</p>
        ) : (
          history.map((d) => (
            <LedgerRow
              key={d.id}
              state={<StateChip tone={TONE[d.status] ?? "neutral"}>{d.status}</StateChip>}
              metrics={
                seedGoalView(d) ? (
                  <span className="flex flex-col items-end gap-0.5">
                    <span>{formatDateTime(d.grabbedAt)}</span>
                    {seedGoal(d)}
                  </span>
                ) : (
                  formatDateTime(d.grabbedAt)
                )
              }
            >
              {d.resourceHref ? (
                <a href={d.resourceHref} className="block truncate text-ui hover:text-accent hover:underline">{d.title}</a>
              ) : (
                <p className="truncate text-ui">{d.title}</p>
              )}
              {d.failureReason && (
                <p className="truncate text-meta text-danger">{failureText(d.failureReason)}</p>
              )}
              {/* OP064: how long it took from the grab until it was in */}
              {grabTurnaround(d) && <p className="text-meta text-ink-3">{grabTurnaround(d)}</p>}
              <LandingList row={d} />
              <RemovalSafetyLine row={d} />
              <Link to="/activity" search={downloadTimelineSearch(d)} className="text-meta text-accent hover:underline">{t("downloadsPage.timeline")}</Link>
              {d.status === "failed" && d.resourceRef && (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-meta text-ink-2">
                  {t("downloadsPage.searchAgain")}
                  <MediaSearchActions resourceRef={d.resourceRef} label={d.title} compact />
                </div>
              )}
              {/* OP066: a failed grab has no block button because it is already on the blocklist */}
              {d.status === "failed" && d.resourceRef && (
                <p className="mt-1 text-meta text-ink-3">
                  {t("downloadsPage.autoBlocked")}{" "}
                  <Link to="/activity" search={{ tab: "blocklist" }} className="text-accent hover:underline">
                    {t("downloadsPage.openBlocklist")}
                  </Link>
                </p>
              )}
              {d.status !== "failed" && (
                <div className="mt-1">
                  <BlocklistGrabButton grabId={d.id} title={d.title} disabled={effectsDisabled} resourceRef={d.resourceRef} />
                </div>
              )}
            </LedgerRow>
          ))
        )}
        <DownloadPagination data={historyQuery.isSuccess ? historyQuery.data : undefined} busy={historyQuery.isFetching || historyInput.trim() !== historySearch} cursors={historyCursors} onChange={setHistoryCursors} />
      </section>
    </div>
  );
}

/** The active list in the chain's two stations; the plain total while the split is not known. */
function activeSummary(total: number, waiting: number | null): string {
  return waiting === null || waiting === 0 || waiting > total
    ? formatNumber(total)
    : t("downloads.activeSplit", { moving: formatNumber(total - waiting), waiting: formatNumber(waiting) });
}

/** OP053: a client that is untested or failing can be tested in place; the result shows inline. */
function ClientTestNow({ clientId, name }: { clientId: string; name: string }) {
  const qc = useQueryClient();
  const test = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; message?: string; latencyMs?: number }>(`/download-clients/${encodeURIComponent(clientId)}/test`, { method: "POST" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["download-clients"] }),
  });
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 text-meta">
      <Button
        variant="secondary"
        disabled={test.isPending}
        aria-label={t("downloadsPage.testClientNamed", { name })}
        onClick={() => test.mutate()}
      >
        {test.isPending ? t("downloadsPage.testingClient") : t("downloadsPage.testClientNow")}
      </Button>
      {test.isSuccess && (
        <span role="status" className={test.data.ok ? "text-success" : "text-danger"}>
          {test.data.ok
            ? t("downloadsPage.clientTestOk", { ms: test.data.latencyMs ?? "—" })
            : clientErrorLabel(test.data.message ?? "")}
        </span>
      )}
      {test.isError && (
        <span role="alert" className="text-danger">
          {test.error instanceof Error ? test.error.message : t("downloadsPage.clientTestFailed")}
        </span>
      )}
    </div>
  );
}

/** OP028: "Download first" moves this queued job to the top of its client's queue. */
function DownloadFirstButton({ row, disabled, disabledReason }: { row: DownloadRow; disabled: boolean; disabledReason: string }) {
  const qc = useQueryClient();
  const first = useMutation({
    mutationFn: () =>
      api(
        `/download-clients/${encodeURIComponent(row.downloadClientId!)}/jobs/${encodeURIComponent(row.externalClientJobId!)}/priority`,
        { method: "POST", body: JSON.stringify({ priority: "top" }) }
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["downloads"] }),
  });
  return (
    <p className="mt-1 flex flex-wrap items-center gap-2 text-meta">
      <Button
        variant="secondary"
        aria-label={t("downloadFirst.for", { title: row.title })}
        disabled={disabled || first.isPending || first.isSuccess}
        onClick={() => first.mutate()}
      >
        {t("downloadFirst.action")}
      </Button>
      {disabled && <span className="text-ink-3">{disabledReason}</span>}
      {first.isSuccess && <span role="status" className="text-success">{t("downloadFirst.done")}</span>}
      {first.isError && (
        <span role="alert" className="text-danger">
          {first.error instanceof Error ? first.error.message : t("downloadFirst.failed")}
        </span>
      )}
    </p>
  );
}

const PATH_BADGE_CLASS: Record<PathBadgeTone, string> = {
  success: "text-success",
  warning: "text-warning",
  neutral: "text-ink-3",
};

/** OP056: the last path check as a badge, with a read-only way to check again. */
export function ClientPathBadge({ client }: { client: ClientRow }) {
  const qc = useQueryClient();
  const recheck = useMutation({
    mutationFn: () => api<unknown>(`/download-clients/${encodeURIComponent(client.id)}/path-validation`),
    onSettled: () => qc.invalidateQueries({ queryKey: ["download-clients"] }),
  });
  const badge = clientPathBadge(client.lastPathCheck);
  if (!badge) return null;
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta">
      <span className="text-ink-3">{t("clientPathBadge.label")}:</span>
      <span className={`font-medium ${PATH_BADGE_CLASS[badge.tone]}`}>{badge.text}</span>
      {client.lastPathCheck && (
        <span className="text-ink-3">
          {t("clientPathBadge.checkedAt", { time: formatRelative(client.lastPathCheck.checkedAt) })}
        </span>
      )}
      <Button
        variant="ghost"
        aria-label={t("clientPathBadge.recheckFor", { name: client.name })}
        disabled={recheck.isPending}
        onClick={() => recheck.mutate()}
      >
        {recheck.isPending ? t("clientPathBadge.checking") : t("clientPathBadge.recheck")}
      </Button>
      {recheck.isError && (
        <span role="alert" className="basis-full text-danger">
          {t("clientPathBadge.recheckFailed", { reason: connectionFailureText(recheck.error) })}
        </span>
      )}
    </p>
  );
}

/** OP046: a job named only by its info hash is still waiting for metadata. */
function ObservedJobTitle({ name, firstSeenAt }: { name: string; firstSeenAt: string }) {
  const view = observedJobName({ name, firstSeenAt });
  if (view.kind === "name") return <p className="truncate font-medium">{view.name}</p>;
  return (
    <p className="truncate font-medium">
      {t("downloadsPage.fetchingMetadata")}{" "}
      <span className="text-meta text-ink-3">{view.shortHash}</span>
      {view.stalled && <span className="ml-2 text-meta text-warning">{t("downloadsPage.metadataStalled")}</span>}
    </p>
  );
}

/** OP048: what is moving first; finished and seeding jobs fold away under one summary. */
function ObservedJobs({ jobs, render }: { jobs: ObservedJob[]; render: (job: ObservedJob) => React.ReactNode }) {
  // OP051: while the pointer or focus is in the list, the order stays still; changes wait behind a button
  const [snapshot, setSnapshot] = useState<ObservedJob[] | null>(null);
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const reading = pointerInside || focusInside;
  useEffect(() => {
    if (!reading) setSnapshot(null);
  }, [reading]);
  const freeze = (): void => setSnapshot((current) => current ?? jobs);
  const view = frozenOrder(reading ? snapshot : null, jobs);
  const { moving, settled } = splitObservedJobs(view.shown);
  return (
    <div
      onPointerEnter={() => { setPointerInside(true); freeze(); }}
      onPointerLeave={() => setPointerInside(false)}
      onFocus={() => { setFocusInside(true); freeze(); }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusInside(false); }}
    >
      {reading && view.changes > 0 && (
        <div className="sticky top-[var(--app-header-height,0px)] z-10 flex flex-wrap items-center gap-2 bg-canvas py-1.5" role="status">
          <span className="text-meta text-ink-3">{t("frozenOrder.held")}</span>
          <Button variant="secondary" onClick={() => setSnapshot(jobs)}>
            {t(view.changes === 1 ? "frozenOrder.showOne" : "frozenOrder.show", { count: view.changes })}
          </Button>
        </div>
      )}
      {moving.map((job) => <div key={job.id}>{render(job)}</div>)}
      {settled.length > 0 && (
        <details className="mt-2 rounded-panel border border-rule">
          <summary className="cursor-pointer px-3 py-2 text-meta font-medium text-ink-2 hover:text-ink">
            {t("downloadsPage.settledJobs", { count: settled.length })}
          </summary>
          <div className="px-1 pb-1">
            {settled.map((job) => <div key={job.id}>{render(job)}</div>)}
          </div>
        </details>
      )}
    </div>
  );
}

function DownloadPagination({ data, busy, cursors, onChange }: {
  data: DownloadListResponse | undefined; busy: boolean; cursors: (string | null)[]; onChange: (cursors: (string | null)[]) => void;
}) {
  if (cursors.length === 1 && !data?.nextCursor) return null;
  return <div className="mt-3 flex flex-wrap items-center gap-3">
    <Button disabled={busy || cursors.length < 2} onClick={() => onChange(cursors.slice(0, -1))}>{t("downloadsPage.previousDownloads")}</Button>
    {data && <span className="text-xs text-ink-3">{t("downloadsPage.pageCount", { shown: data.downloads.length, total: data.total })}</span>}
    <Button disabled={busy || !data?.nextCursor} onClick={() => { if (data?.nextCursor) onChange([...cursors, data.nextCursor]); }}>{t("downloadsPage.nextDownloads")}</Button>
  </div>;
}
