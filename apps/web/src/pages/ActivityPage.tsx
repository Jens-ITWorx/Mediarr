import { withReadableQueryData, isReadAccessRefusal } from "../lib/cached-read.js";
import { onRovingKeyDown } from "../lib/roving-group.js";
import { UpgradeSuccessNotice } from "../components/UpgradeSuccessNotice.js";
import { ActivityReplacementFacts } from "../components/RecordedReplacementFacts.js";
import { ActivityPathBrowser } from "../components/ActivityPathBrowser.js";
import { selectedRow, useTabletSplit } from "../lib/tablet-split.js";
import { useId, Fragment, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { HeldBackActivity } from "../components/HeldBackActivity.js";
import { Link, useRouter } from "@tanstack/react-router";
import { notifyManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ActivityAction,
  ActivityDetailResponse,
  ActivityItem,
  ActivityListResponse,
  ActivityPhase,
} from "@mediarr/contracts";
import { API_V1 } from "@mediarr/contracts/core";
import { api } from "../lib/api.js";
import { phaseDurations } from "../lib/activity-phase-durations.js";
import { countLabel, countsQuery, pageRangeText, type BoundedCount } from "../lib/activity-counts.js";
import {
  createLiveBatcher,
  createTrailingCoalescer,
  isProgressOnlyActivityEvent,
  liveConnection,
  JobStatusTracker,
  openLiveEventStream,
  parseJobChange,
  patchActivityJobProgress,
  type LiveJobChange,
} from "../lib/live-updates.js";
import { musicTransferId } from "../lib/music-import-recovery.js";
import { journalResumeView } from "../lib/activity-resume.js";
import { MusicImportRecovery } from "../components/MusicImportRecovery.js";
import { DownloadPauseControls } from "../components/DownloadPauseControls.js";
import { DownloadRemoveControl } from "../components/DownloadRemoveControl.js";
import { AttentionDismissButton } from "../components/AttentionDismissButton.js";
import { canDismissAttention } from "../lib/attention-dismiss.js";
import { canRemoveFromClient } from "../lib/download-removal.js";
import { formatBytes, formatClockTime, formatDate, formatDateTime } from "../lib/format.js";
import { readyAround } from "../lib/eta.js";
import {
  Avatar,
  Button,
  DiagnosticBanner,
  EmptyState,
  IconStateChip,
  PageHeader,
  ReelMeter,
  QueryErrorState,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
} from "../components/ui/index.js";
import { BlocklistPanel } from "../components/BlocklistPanel.js";
import { BLOCKLIST_FIRST_PAGE_KEY } from "../lib/blocklist-keys.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { disabledReasonLabel } from "../lib/operator-copy.js";
import { useReplaceUrl } from "../lib/replace-url.js";
import { confirmAction } from "../components/ConfirmHost.js";
import { tabTitleNotifier } from "../lib/tab-title.js";
import { UiIcon } from "../components/UiIcon.js";
import { Tooltip } from "../components/ui/Tooltip.js";
import { mediaKindIcon } from "../lib/media-icons.js";
import { activityActorLabel } from "../lib/activity-actor.js";
import { activityOriginLabel } from "../lib/activity-origin.js";
import { activityRowHint } from "../lib/activity-row-hints.js";
import { groupAttentionByCause, groupAttentionByEntity } from "../lib/activity-groups.js";
import {
  activityDayKey,
  activityDayKind,
  activityDuration,
  activityPhaseIcon,
  activityOutcome,
  contextEntityHref,
  liveIndicatorText,
  permissionSummary,
  afterCancelFor,
  reconnectedNotice,
  refusedCommandText,
  stopPendingText,
  type AfterCancel,
  splitEvidence,
} from "../lib/activity-view.js";
import { statusLabel } from "../lib/status-catalog.js";
import { jobTypeLabel } from "../lib/held-back.js";
import { useColumnSet, type ColumnDefinition } from "../lib/column-set.js";
import { ColumnPicker } from "../components/ColumnPicker.js";
import { ACTIVITY_EXPORT_LIMIT, activityCsv, activityExportFileName } from "../lib/activity-export.js";
import { downloadCsv } from "../lib/csv.js";
import { hasActiveFilters, latestCompletions } from "../lib/activity-recent.js";
import { ImportUndoReview } from "../components/ImportUndoReview.js";

type ActivityTab = "active" | "history" | "attention" | "blocklist";
interface Filters {
  text: string;
  domain: string;
  entity: string;
  phase: string;
  state: string;
  client: string;
  representation: string;
}

const TABS: Array<{ id: ActivityTab; label: MessageKey }> = [
  { id: "active", label: "activityCenter.tab.active" },
  { id: "history", label: "activityCenter.tab.history" },
  { id: "attention", label: "activityCenter.tab.attention" },
  { id: "blocklist", label: "activityCenter.tab.blocklist" },
];
const PHASES: ActivityPhase[] = [
  "SEARCHING",
  "DECIDING",
  "QUEUED",
  "DISPATCHING",
  "DOWNLOADING",
  "RECONCILING",
  "DOWNLOADED",
  "VERIFYING",
  "IMPORTING",
  "POST_PROCESSING",
  "PUBLISHING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "BLOCKED",
];
const DOMAINS = [
  "movie",
  "series",
  "episode",
  "album",
  "music",
  "book",
  "podcast-episode",
  "comic-issue",
  "audiobook-edition",
  "creator-media",
  "system",
];
const EMPTY_FILTERS: Filters = {
  text: "",
  domain: "",
  entity: "",
  phase: "",
  state: "",
  client: "",
  representation: "",
};

function readInitialState(): { tab: ActivityTab; filters: Filters; open: string | null } {
  const params = new URLSearchParams(window.location.search);
  const requestedTab = params.get("tab");
  return {
    tab:
      requestedTab === "history" || requestedTab === "attention" || requestedTab === "blocklist"
        ? requestedTab
        : "active",
    // OP004: a link can open one item directly (?open=<activity id>).
    open: params.get("open"),
    filters: {
      text: params.get("q") ?? "",
      domain: params.get("domain") ?? "",
      entity: params.get("entity") ?? "",
      phase: params.get("phase") ?? "",
      state: params.get("state") ?? "",
      client: params.get("client") ?? "",
      representation: params.get("representation") ?? "",
    },
  };
}

function queryString(filters: Filters, cursor: string | null): string {
  const params = new URLSearchParams({ limit: "50", order: "desc" });
  if (filters.text.trim()) params.set("text", filters.text.trim());
  if (filters.domain) params.set("domain", filters.domain);
  if (filters.entity.trim()) params.set("entity", filters.entity.trim());
  if (filters.phase) params.set("phase", filters.phase);
  if (filters.state.trim()) params.set("state", filters.state.trim());
  if (filters.client.trim()) params.set("client", filters.client.trim());
  if (filters.representation.trim()) params.set("representation", filters.representation.trim());
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

/** OP018: entity, phase and actions always show; the rest can be hidden per device. */
function activityColumns(): ColumnDefinition[] {
  return [
    { id: "entity", label: t("activityCenter.col.entity"), required: true },
    { id: "representation", label: t("activityCenter.col.representation"), offByDefault: true },
    { id: "phase", label: t("activityCenter.col.phase"), required: true },
    { id: "progress", label: t("activityColumns.progressOrDuration") },
    { id: "client", label: t("activityCenter.col.client"), offByDefault: true },
    { id: "source", label: t("activityCenter.col.source"), offByDefault: true },
    { id: "status", label: t("activityCenter.col.status"), offByDefault: true },
    { id: "eta", label: t("activityColumns.etaOrOutcome") },
    { id: "updated", label: t("activityCenter.col.updated") },
    { id: "actions", label: t("activityCenter.col.actions"), required: true },
  ];
}

function toneFor(item: ActivityItem): StateTone {
  if (item.phase === "FAILED") return "danger";
  if (item.phase === "BLOCKED" || item.phase === "RECONCILING") return "warning";
  if (item.phase === "DOWNLOADING") return "downloading";
  if (item.phase === "IMPORTING" || item.phase === "VERIFYING") return "importing";
  if (item.progress.seeding) return "seeding";
  if (item.phase === "COMPLETED") return "success";
  if (item.phase === "CANCELLED") return "neutral";
  return "info";
}

/**
 * Master TODO 185: a missing value is shown truthfully. Work that never involves a download client
 * (enrichment, scans, reconciliation) has no representation, client, source, progress or ETA to
 * report — that is "not applicable" (—), not "unknown". A download whose client did not report a
 * value is "not reported". Neither is rendered as an alarming UNKNOWN.
 */
function involvesTransfer(item: ActivityItem): boolean {
  return (
    item.client != null ||
    /grab|download|import|acquire|torrent|nzb|usenet/i.test(`${item.type} ${item.phase}`)
  );
}
const NOT_APPLICABLE = "—";
const notReported = (): string => t("activityCenter.notReported");
function missing(item: ActivityItem): string {
  return involvesTransfer(item) ? notReported() : NOT_APPLICABLE;
}
function missingTitle(item: ActivityItem): string {
  return involvesTransfer(item)
    ? t("activityCenter.notReported.title")
    : t("activityCenter.notApplicable.title");
}

function humanBytes(value: number | null): string {
  return value == null ? notReported() : formatBytes(value);
}

function humanEta(value: number | null, item?: ActivityItem): string {
  if (value == null) return item ? missing(item) : notReported();
  if (value < 60) return `${Math.round(value)}s`;
  if (value < 3600) return `${Math.round(value / 60)}m`;
  return `${Math.floor(value / 3600)}h ${Math.round((value % 3600) / 60)}m`;
}

/** VI010: "ready around 21:40" or "tomorrow 00:35" under the remaining time. */
function ReadyAround({ etaSeconds }: { etaSeconds: number | null }) {
  const ready = readyAround(etaSeconds);
  if (!ready) return null;
  const time = formatClockTime(ready.at.getTime());
  return (
    <span className="block text-ink-3">
      {ready.kind === "today"
        ? t("activityCenter.readyAround", { time })
        : ready.kind === "tomorrow"
          ? t("activityCenter.readyTomorrow", { time })
          : t("activityCenter.readyOn", { when: formatDateTime(ready.at.toISOString()) })}
    </span>
  );
}

/** VI120: the sidebar's media glyph, not two-letter initials, so a kind reads the same everywhere. */
function DomainBadge({ domain }: { domain: string }) {
  return (
    <span
      role="img"
      className="inline-grid h-7 w-7 shrink-0 place-items-center rounded-panel border border-rule text-ink-3"
      aria-label={t("activityCenter.domainBadge", { domain })}
    >
      <UiIcon name={domain === "system" ? "dns" : mediaKindIcon(domain)} className="text-ui" />
    </span>
  );
}

function ProgressCell({ item }: { item: ActivityItem }) {
  const percent = item.progress.percent;
  return (
    <div className="min-w-32">
      {percent == null ? (
        <Tooltip content={missingTitle(item)}>
          <span className="text-meta text-ink-3">{missing(item)}</span>
        </Tooltip>
      ) : (
        <div className="flex items-center gap-2">
          <ReelMeter
            value={percent / 100}
            segments={8}
            label={t("activityCenter.progressLabel", { title: item.entityTitle, percent: Math.round(percent) })}
          />
          <span className="text-meta">{Math.round(percent)}%</span>
        </div>
      )}
      {(item.progress.totalBytes != null || item.progress.speedBytesPerSecond != null) && (
        <p className="mt-1 text-meta text-ink-3">
          {humanBytes(item.progress.downloadedBytes)} / {humanBytes(item.progress.totalBytes)}
          {item.progress.speedBytesPerSecond != null
            ? ` · ${humanBytes(item.progress.speedBytesPerSecond)}/s`
            : ""}
        </p>
      )}
    </div>
  );
}

const ACTION_LABELS = {
  RETRY: "activityAction.retry",
  RETRY_SEARCH: "activityAction.retrySearch",
  CANCEL: "activityAction.cancel",
  BLOCK_RELEASE: "activityAction.blockRelease",
  OPEN_SEARCH: "activityAction.openSearch",
  INSPECT_DECISION: "activityAction.inspectDecision",
  OPEN_ENTITY: "activityAction.openEntity",
  OPEN_ATTENTION: "activityAction.openAttention",
} as const satisfies Record<ActivityAction["kind"], MessageKey>;

/** The server names its actions in English; the kind says the same in the reader's language. */
function actionLabel(action: ActivityAction): string {
  if (action.kind === "CANCEL" && action.label === "Cancel requested") return t("activityAction.cancelRequested");
  return t(ACTION_LABELS[action.kind]);
}

function ActivityActionButton({
  action,
  onDetail,
  onCommand,
}: {
  action: ActivityAction;
  /** In a row, "Open Attention item" opens the row's own detail; in the detail it follows the link. */
  onDetail?: () => void;
  onCommand: (action: ActivityAction) => void;
}) {
  // In-app navigation keeps the loaded app and its cached data; a full reload would not.
  const router = useRouter();
  if (action.kind === "OPEN_ATTENTION" && onDetail)
    return (
      <Button variant="ghost" onClick={onDetail}>
        {actionLabel(action)}
      </Button>
    );
  if (action.command)
    return (
      <Tooltip content={disabledReasonLabel(action.disabledReason)}>
        <span className="inline-flex" tabIndex={!action.enabled && action.disabledReason ? 0 : undefined}>
          <Button
            variant={action.kind === "CANCEL" ? "danger" : "secondary"}
            disabled={!action.enabled}
            onClick={() => onCommand(action)}
          >
            {actionLabel(action)}
          </Button>
        </span>
      </Tooltip>
    );
  if (action.href)
    return (
      <Button
        variant="ghost"
        disabled={!action.enabled}
        title={disabledReasonLabel(action.disabledReason)}
        onClick={() => router.history.push(action.href!)}
      >
        {action.kind === "OPEN_ATTENTION" ? t("activityAction.openAttentionItem") : actionLabel(action)}
      </Button>
    );
  return null;
}

/** A clock that moves every `intervalMs` while it is needed; null leaves it still. */
function useTicker(intervalMs: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs == null) return;
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return intervalMs == null ? Date.now() : now;
}

function ActivityRow({
  item,
  expanded,
  history,
  cols,
  stopRequestedAt,
  onToggle,
  onCommand,
  detailInline = true,
}: {
  item: ActivityItem;
  expanded: boolean;
  /** MA081: false on a tablet, where the open detail stands beside the list instead */
  detailInline?: boolean;
  /** OP011: finished work shows how long it took and how it ended instead of progress and ETA. */
  history: boolean;
  /** OP018: the columns this device shows. */
  cols: ReadonlySet<string>;
  /** OP020: when this page asked to stop this item, if it did. */
  stopRequestedAt?: number | undefined;
  onToggle: () => void;
  onCommand: (action: ActivityAction) => void;
}) {
  const actions = item.actions
    .filter((action) => action.kind === "CANCEL" || action.kind === "OPEN_SEARCH")
    .slice(0, 2);
  const hint = activityRowHint(item);
  const stopPending = item.cancellation === "CANCEL_REQUESTED";
  const now = useTicker(stopPending && stopRequestedAt != null ? 5_000 : null);
  // OP026: one observation pass at the clients settles an uncertain dispatch (read-only job)
  const checkClient = useMutation({
    mutationFn: () => api<{ jobId: string }>("/download-clients/observe", { method: "POST" }),
  });
  return (
    <>
      <tr
        id={`activity-row-${item.id}`}
        className={`scroll-mt-24 border-b border-rule align-middle hover:bg-interactive/50 ${expanded ? "bg-interactive/40" : ""}`}
      >
        <td className="px-3 py-2.5">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            className="flex max-w-[22rem] items-center gap-2 text-left hover:text-accent"
          >
            <DomainBadge domain={item.domain} />
            <span className="min-w-0">
              <span className="block truncate text-ui font-medium">{item.entityTitle}</span>
              {/* a grab is already named by its phase; other work says which job it is */}
              {item.type !== "acquisition" && (
                <span className="block truncate text-meta text-ink-3">{jobTypeLabel(item.type)}</span>
              )}
              {activityOriginLabel(item.origin) && (
                // OP017: why this was grabbed, from the search that found it
                <span className="mt-0.5 block">
                  <StateChip tone={item.origin === "upgrade" ? "importing" : "neutral"}>
                    <span className="sr-only">{t("activityOrigin.label")} </span>
                    {activityOriginLabel(item.origin)}
                  </StateChip>
                </span>
              )}
              {activityActorLabel(item.actor) && (
                <span className="flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
                  {/* SN104: the same coloured initial as in the sidebar */}
                  {item.actor?.kind === "user" && item.actor.name ? <Avatar name={item.actor.name} /> : null}
                  <span className="truncate">{activityActorLabel(item.actor)}</span>
                </span>
              )}
              {hint && (
                <span
                  className={`block text-meta ${hint.tone === "warning" ? "text-warning" : "text-ink-3"}`}
                >
                  {hint.text}
                </span>
              )}
              {stopPending && (
                // OP020: the stop is on its way; a calm spinner until the client confirms it
                <span className="flex items-center gap-1 text-meta text-ink-3">
                  <UiIcon name="progress_activity" className="animate-spin text-meta [animation-duration:2s] motion-reduce:animate-none" />
                  {stopPendingText(stopRequestedAt, now)}
                </span>
              )}
            </span>
          </button>
          {history && <ActivityReplacementFacts item={item} />}
          {hint?.workbench && (
            <Link className="mt-1 block text-meta text-accent underline" to="/workbench">
              {t("activityHints.openWorkbench")}
            </Link>
          )}
          {hint?.checkClient && (
            <div className="mt-1">
              <Button
                variant="ghost"
                disabled={checkClient.isPending || checkClient.isSuccess}
                onClick={() => checkClient.mutate()}
              >
                {checkClient.isSuccess ? t("activityHints.checkStarted") : t("activityHints.checkClient")}
              </Button>
              {checkClient.isError && (
                <p className="text-meta text-danger">{(checkClient.error as Error).message}</p>
              )}
            </div>
          )}
        </td>
        {cols.has("representation") && <td className="px-3 py-2.5 text-meta text-ink-2">
          {item.representation ?? (
            <Tooltip content={missingTitle(item)}>
              <span>{missing(item)}</span>
            </Tooltip>
          )}
        </td>}
        <td className="px-3 py-2.5">
          {/* VI079: a fixed glyph per kind of event beside its state */}
          <span className="inline-flex items-center gap-1.5">
            <UiIcon name={activityPhaseIcon(item.phase)} className="text-ui text-ink-3" />
            <StateChip tone={toneFor(item)}>{item.phase}</StateChip>
          </span>
        </td>
        {cols.has("progress") && <td className="px-3 py-2.5">
          {history ? (
            <span className="text-meta text-ink-2">{activityDuration(item) ?? NOT_APPLICABLE}</span>
          ) : (
            <ProgressCell item={item} />
          )}
        </td>}
        {cols.has("client") && <td className="px-3 py-2.5 text-meta text-ink-2">
          <Tooltip content={item.client ? undefined : missingTitle(item)}>
            <span tabIndex={item.client ? undefined : 0}>{item.client?.name ?? missing(item)}</span>
          </Tooltip>
        </td>}
        {cols.has("source") && <td className="px-3 py-2.5 text-meta text-ink-2">
          <Tooltip content={item.source ? undefined : missingTitle(item)}>
            <span tabIndex={item.source ? undefined : 0}>{item.source ?? missing(item)}</span>
          </Tooltip>
        </td>}
        {cols.has("status") && <td className="px-3 py-2.5 text-meta text-ink-2">{statusLabel(item.state)}</td>}
        {cols.has("eta") && <td className="px-3 py-2.5 text-meta text-ink-2">
          {history ? (
            <IconStateChip {...activityOutcome(item.phase)} />
          ) : (
            <>
              {humanEta(item.progress.etaSeconds, item)}
              <ReadyAround etaSeconds={item.progress.etaSeconds} />
            </>
          )}
        </td>}
        {cols.has("updated") && <td className="whitespace-nowrap px-3 py-2.5 text-meta text-ink-3">
          {formatDateTime(item.updatedAt)}
        </td>}
        <td className="px-3 py-2.5">
          <div className="flex justify-end gap-1">
            <Button variant="ghost" onClick={onToggle}>
              {expanded ? t("activityCenter.close") : t("activityCenter.details")}
            </Button>
            {actions.map((action) => (
              <ActivityActionButton
                key={action.kind}
                action={action}
                onDetail={onToggle}
                onCommand={onCommand}
              />
            ))}
            {!history && item.bucket === "ACTIVE" && item.grabRef && <DownloadPauseControls grabId={item.grabRef} resourceRef={item.entityRef} />}
          </div>
        </td>
      </tr>
      {expanded && detailInline && (
        <tr className="border-b border-rule">
          <td colSpan={cols.size} className="bg-raised px-4 py-4">
            <ActivityDetailPanel id={item.id} item={item} onCommand={onCommand} />
          </td>
        </tr>
      )}
    </>
  );
}

function ActivityDetailPanel({
  id,
  item,
  onCommand,
}: {
  id: string;
  item: ActivityItem;
  onCommand: (action: ActivityAction) => void;
}) {
  const detail = useQuery({
    queryKey: ["activity-detail", id],
    queryFn: () => api<ActivityDetailResponse>(`/activity/${encodeURIComponent(id)}`),
  });
  if (detail.isPending)
    return <p className="text-meta text-ink-3">{t("activityCenter.detail.loading")}</p>;
  if (detail.isError || !detail.data)
    return (
      <DiagnosticBanner code="DETAIL_UNAVAILABLE" title={t("activityCenter.detail.unavailable")}>
        {t("activityCenter.detail.unavailableHint")}
      </DiagnosticBanner>
    );
  const value = detail.data.activity;
  const transferId = item.type === "soulseek-acquisition" ? musicTransferId(item.id) : null;
  // OP016: a half-finished import says whether and how it resumes (only existing durable paths)
  const resume = journalResumeView(value.journal, value.subjobs);
  const durations = phaseDurations(value.transitions, { running: item.bucket === "ACTIVE", now: Date.now() });
  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(22rem,0.75fr)]">
      <div className="space-y-4">
        {resume && (
          <section
            aria-label={t("activityResume.region")}
            className="rounded-panel border border-warning/50 bg-warning/10 px-4 py-3 text-meta"
          >
            <p className="font-medium text-ink">{resume.headline}</p>
            <p className="mt-1 text-ink-2">{resume.explanation}</p>
            {resume.link === "workbench" && (
              <p className="mt-1">
                <a className="text-accent underline hover:opacity-90" href={workbenchLink("IMPORT_NEEDS_REVIEW", item.id)}>
                  {t("activityResume.workbench")}
                </a>
              </p>
            )}
          </section>
        )}
        {item.error && (
          <DiagnosticBanner code={item.error.code} title={item.error.whatHappened}>
            {item.error.why} {item.error.mediarrAction}
            {item.error.permission && <PermissionFix permission={item.error.permission} />}
            {/* M30 entry point: a failure the operator can actually act on leads into the Workbench,
                carrying its context so they land on the right evidence rather than a blank scan. */}
            {WORKBENCH_REPAIRABLE.has(item.error.code) && (
              <p className="mt-2">
                <a
                  className="text-accent underline hover:opacity-90"
                  href={workbenchLink(item.error.code, item.id)}
                >
                  {item.error.code === "UNPACK_RECONCILIATION_REQUIRED" ||
                  item.error.code === "UNSAFE_ARCHIVE"
                    ? t("activityCenter.workbench.inspect")
                    : t("activityCenter.workbench.repair")}
                </a>
              </p>
            )}
          </DiagnosticBanner>
        )}
        <EvidenceGrid
          entries={[
            { label: t("activityCenter.ev.identity"), value: item.canonicalIdentity },
            { label: t("activityCenter.ev.release"), value: value.selectedRelease },
            {
              label: t("activityCenter.ev.score"),
              value: value.score == null ? null : String(value.score),
              // OP010: the score opens the decision it came from, with its per-rule build-up
              href: decisionHref(value.item.actions) ?? decisionHref(item.actions),
            },
            {
              label: t("activityCenter.ev.client"),
              value: item.client ? `${item.client.name} · ${item.client.kind}` : null,
            },
            { label: t("activityCenter.ev.clientJob"), value: item.progress.infoHash },
            { label: t("activityCenter.ev.path"), value: item.progress.downloadPath, browsePath: true },
            { label: t("activityCenter.ev.tracker"), value: item.progress.trackerState },
            {
              label: t("activityCenter.ev.ratio"),
              value:
                item.progress.ratio == null
                  ? null
                  : `${item.progress.ratio.toFixed(2)}${item.progress.seeding ? t("activityCenter.ev.seeding") : ""}`,
            },
            {
              label: t("activityCenter.ev.upload"),
              value:
                item.progress.uploadSpeedBytesPerSecond == null
                  ? null
                  : `${humanBytes(item.progress.uploadSpeedBytesPerSecond)}/s`,
            },
            { label: t("activityCenter.ev.provenance"), value: item.provenance.join(" → ") },
          ]}
        />
        <div className="flex flex-wrap gap-2">
          {item.actions.map((action) => (
            <ActivityActionButton
              key={action.kind}
              action={action}
              onCommand={onCommand}
            />
          ))}
          {/* A stuck grab can leave its download client, with an optional block and new search */}
          {item.id.startsWith("grab:") && item.grabRef && canRemoveFromClient(item.state) && (
            <DownloadRemoveControl grabId={item.grabRef} title={item.entityTitle} />
          )}
          {canDismissAttention(item) && <AttentionDismissButton activityId={item.id} />}
        </div>
        {(value.mediaTruth || value.journal || value.recovery) && (
          <div className="grid gap-3 sm:grid-cols-3">
            <Evidence
              label={t("activityCenter.ev.mediaTruth")}
              value={
                value.mediaTruth
                  ? `${value.mediaTruth.status}${value.mediaTruth.explanation ? ` · ${value.mediaTruth.explanation}` : ""}`
                  : null
              }
            />
            <Evidence
              label={t("activityCenter.ev.journal")}
              value={
                value.journal
                  ? t("activityCenter.ev.journalValue", {
                      status: value.journal.status,
                      done: value.journal.completedOperations,
                      total: value.journal.operationCount ?? "?",
                    })
                  : null
              }
            />
            <Evidence
              label={t("activityCenter.ev.recovery")}
              value={
                value.recovery ? `${statusLabel(value.recovery.state)} · ${value.recovery.explanation}` : null
              }
            />
          </div>
        )}
        {/* OP098: whether this import could be undone, read from its journal (no action offered) */}
        {value.journal?.status === "completed" && <ImportUndoReview planId={value.journal.planId} scope={[id]} />}
      </div>
      <div>
        <h3 className="mb-2 text-label font-medium uppercase tracking-label text-ink-3">
          {t("activityCenter.transitions")}
        </h3>
        <ol className="max-h-72 overflow-y-auto border-l border-rule pl-4">
          {value.transitions.length === 0 ? (
            <li className="py-2 text-meta text-ink-3">{t("activityCenter.transitions.empty")}</li>
          ) : (
            value.transitions.map((transition, index) => (
              <li
                key={`${transition.occurredAt}-${index}`}
                className="relative border-b border-rule py-2 last:border-b-0"
              >
                <span className="absolute -left-[1.19rem] top-3 h-1.5 w-1.5 rounded-full bg-ink-3" />
                <p className="flex flex-wrap items-center gap-x-2 text-meta text-ink-3">
                  <span>{formatDateTime(transition.occurredAt)}</span>
                  {/* OP007: how long this step lasted; the longest one says so in words */}
                  {durations[index]?.text && (
                    <span className={durations[index]!.longest ? "font-medium text-warning" : ""}>
                      {t("activityPhase.lasted", { duration: durations[index]!.text! })}
                      {durations[index]!.longest ? ` · ${t("activityPhase.longest")}` : ""}
                    </span>
                  )}
                </p>
                <p className="text-meta font-medium">
                  {statusLabel(jobTypeLabel(transition.phase))} · {statusLabel(transition.state)}
                </p>
                {transition.explanation && (
                  <p className="text-meta text-ink-2">{transition.explanation}</p>
                )}
              </li>
            ))
          )}
        </ol>
        {value.subjobs.length > 0 && (
          // OP008: the subjobs open into a list with each one's status and phase.
          <details className="mt-3">
            <summary className="cursor-pointer text-meta text-ink-3 hover:text-ink">
              {t(
                value.subjobs.length === 1
                  ? "activityCenter.subjobs.one"
                  : "activityCenter.subjobs.other",
                { count: value.subjobs.length }
              )}
            </summary>
            <ul className="mt-2 space-y-1.5 border-l border-rule pl-3">
              {value.subjobs.map((subjob) => (
                <li key={subjob.id} className="text-meta">
                  <p className="font-medium text-ink-2">{jobTypeLabel(subjob.type)}</p>
                  <p className="text-ink-3">
                    {t("activityView.subjobs.status", { status: statusLabel(subjob.status), attempt: subjob.attempt })}
                    {subjob.phase ? ` · ${t("activityView.subjobs.phase", { phase: statusLabel(jobTypeLabel(subjob.phase)) })}` : ""}
                    {subjob.finishedAt
                      ? ` · ${t("activityView.subjobs.finished", { time: formatDateTime(subjob.finishedAt) })}`
                      : subjob.startedAt
                        ? ` · ${t("activityView.subjobs.started", { time: formatDateTime(subjob.startedAt) })}`
                        : ""}
                  </p>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      {transferId && <div className="min-w-0 xl:col-span-2">
        <MusicImportRecovery key={transferId} transferId={transferId} />
      </div>}
    </div>
  );
}

function Evidence({ label, value, href, browsePath }: { label: string; value: string | null; href?: string | null | undefined; browsePath?: boolean | undefined }) {
  return (
    <div className="min-w-0">
      <p className="text-label uppercase tracking-label text-ink-3">{label}</p>
      {value != null && browsePath ? <ActivityPathBrowser path={value} /> : value != null && href ? (
        <a className="mt-0.5 block break-all text-meta text-accent underline hover:opacity-90" href={href}>
          {value}
        </a>
      ) : (
        <p className="mt-0.5 break-all text-meta text-ink-2">{value ?? NOT_APPLICABLE}</p>
      )}
    </div>
  );
}

function decisionHref(actions: readonly ActivityAction[]): string | null {
  const inspect = actions.find((action) => action.kind === "INSPECT_DECISION" && action.enabled && action.href);
  return inspect?.href ?? null;
}

/** OP106: who owns the path Mediarr could not use, and a command to copy that fixes it. */
function PermissionFix({ permission }: { permission: NonNullable<NonNullable<ActivityItem["error"]>["permission"]> }) {
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");
  const copy = async (): Promise<void> => {
    try {
      if (!navigator.clipboard) throw new Error(t("permissionFix.copyFailed"));
      await navigator.clipboard.writeText(permission.fixCommand);
      setCopied("done");
    } catch {
      setCopied("failed");
    }
  };
  return (
    <span className="mt-2 block space-y-1">
      <span className="block">{permissionSummary(permission)}</span>
      <code className="block break-all rounded-control bg-canvas px-2 py-1 text-meta text-ink">{permission.fixCommand}</code>
      <span className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={() => void copy()}>
          {copied === "done" ? t("permissionFix.copied") : t("permissionFix.copy")}
        </Button>
        {copied === "failed" && <span className="text-meta text-danger">{t("permissionFix.copyFailed")}</span>}
      </span>
    </span>
  );
}

/** OP009: filled evidence first; fields without a value fold away under one line. */
function EvidenceGrid({ entries }: { entries: Array<{ label: string; value: string | null; href?: string | null; browsePath?: boolean }> }) {
  const { filled, empty } = splitEvidence(entries);
  return (
    <div className="space-y-2">
      {filled.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filled.map((entry) => (
            <Evidence key={entry.label} label={entry.label} value={entry.value} href={entry.href} browsePath={entry.browsePath} />
          ))}
        </div>
      )}
      {empty.length > 0 && (
        <details>
          <summary className="cursor-pointer text-meta text-ink-3 hover:text-ink">
            {t("activityView.moreEvidence", { count: empty.length })}
          </summary>
          <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {empty.map((entry) => (
              <Evidence key={entry.label} label={entry.label} value={entry.value} />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function FilterBar({
  filters,
  onChange,
  onClear,
}: {
  filters: Filters;
  onChange: (next: Filters) => void;
  onClear: () => void;
}) {
  return (
    <div className="grid gap-2 border-t border-rule py-4 sm:grid-cols-2 lg:grid-cols-[minmax(13rem,2fr)_repeat(5,minmax(7rem,1fr))_auto]">
      <TextInput
        aria-label={t("activityCenter.filter.search")}
        placeholder={t("activityCenter.filter.searchPlaceholder")}
        value={filters.text}
        onChange={(event) => onChange({ ...filters, text: event.target.value })}
      />
      <SelectInput
        aria-label={t("activityCenter.filter.domain")}
        value={filters.domain}
        onChange={(event) => onChange({ ...filters, domain: event.target.value })}
      >
        <option value="">{t("activityCenter.filter.allDomains")}</option>
        {DOMAINS.map((domain) => (
          <option key={domain} value={domain}>
            {domain}
          </option>
        ))}
      </SelectInput>
      <SelectInput
        aria-label={t("activityCenter.filter.phase")}
        value={filters.phase}
        onChange={(event) => onChange({ ...filters, phase: event.target.value })}
      >
        <option value="">{t("activityCenter.filter.allPhases")}</option>
        {PHASES.map((phase) => (
          <option key={phase} value={phase}>
            {statusLabel(phase)}
          </option>
        ))}
      </SelectInput>
      <TextInput
        aria-label={t("activityCenter.filter.state")}
        placeholder={t("activityCenter.filter.statePlaceholder")}
        value={filters.state}
        onChange={(event) => onChange({ ...filters, state: event.target.value })}
      />
      <TextInput
        aria-label={t("activityCenter.filter.client")}
        placeholder={t("activityCenter.filter.clientPlaceholder")}
        value={filters.client}
        onChange={(event) => onChange({ ...filters, client: event.target.value })}
      />
      <TextInput
        aria-label={t("activityCenter.filter.representation")}
        placeholder={t("activityCenter.filter.representationPlaceholder")}
        value={filters.representation}
        onChange={(event) => onChange({ ...filters, representation: event.target.value })}
      />
      <Button variant="ghost" onClick={onClear}>
        {t("activityCenter.filter.clear")}
      </Button>
    </div>
  );
}

/**
 * M30 — failures the Manual Import & Repair Workbench can actually resolve. Context follows the
 * operator: an unpack failure opens the reconciliation view for that grab, everything else opens the
 * repair flow anchored to the failing activity.
 */
const WORKBENCH_REPAIRABLE = new Set([
  "IMPORT_FAILED",
  "IMPORT_RECONCILIATION_REQUIRED",
  "UNPACK_RECONCILIATION_REQUIRED",
  "UNSAFE_ARCHIVE",
  "REPRESENTATION_MISSING",
]);

function workbenchLink(code: string, activityId: string): string {
  const unpack = code === "UNPACK_RECONCILIATION_REQUIRED" || code === "UNSAFE_ARCHIVE";
  return unpack
    ? `/workbench?mode=reconciliation&ref=${encodeURIComponent(activityId)}`
    : `/workbench?mode=repair&ref=${encodeURIComponent(activityId)}`;
}

/** OP019: under "nothing in progress", the last three completed items confirm that work did land. */
function RecentCompletions({ onOpen }: { onOpen: (id: string) => void }) {
  const recent = useQuery({
    queryKey: ["activity", "recent-completions"],
    queryFn: ({ signal }) =>
      api<ActivityListResponse>("/activity/history?limit=10&order=desc&phase=COMPLETED", { signal }),
    staleTime: 30_000,
  });
  const items = latestCompletions(recent.data?.items ?? []);
  if (items.length === 0) return null;
  return (
    <section className="border-t border-rule px-4 py-3" aria-label={t("activityRecent.title")}>
      <h3 className="text-label font-medium uppercase tracking-label text-ink-3">{t("activityRecent.title")}</h3>
      <ul className="mt-2 grid gap-1.5">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 text-ui">
            <Button variant="ghost" onClick={() => onOpen(item.id)}>
              <span className="truncate">{item.entityTitle}</span>
            </Button>
            <span className="text-meta text-ink-3">{formatDateTime(item.completedAt ?? item.updatedAt)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ActivityPage() {
  const tabsId = useId();
  const router = useRouter();
  const initial = useMemo(readInitialState, []);
  const replaceUrl = useReplaceUrl();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<ActivityTab>(initial.tab);
  const [filters, setFilters] = useState<Filters>(initial.filters);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [expanded, setExpanded] = useState<string | null>(initial.open);
  const [heldOnly, setHeldOnly] = useState(() => new URLSearchParams(window.location.search).get("held") === "1");
  const cursor = cursorStack.at(-1) ?? null;
  const params = queryString(filters, cursor);
  const listRead = useQuery({
    queryKey: ["activity", tab, params],
    queryFn: () => api<ActivityListResponse>(`/activity/${tab}?${params}`),
    refetchInterval: tab === "active" ? 30_000 : false,
    enabled: tab !== "blocklist" && !heldOnly,
  });
  const list = withReadableQueryData(listRead);
  // OP012 / OP014: how many items each tab holds under the current filters (bounded, never guessed)
  const countsRead = useQuery({
    queryKey: ["activity", "counts", countsQuery(params)],
    queryFn: ({ signal }) =>
      api<{ active: BoundedCount; attention: BoundedCount; history: BoundedCount }>(
        `/activity/counts?${countsQuery(params)}`,
        { signal }
      ),
    refetchInterval: 60_000,
  });
  const counts = withReadableQueryData(countsRead);
  // the blocklist tab counts from its own first page once that has been read (no extra request)
  const blocklistFirstPage = queryClient.getQueryData<{ total: number }>(BLOCKLIST_FIRST_PAGE_KEY);
  const tabCount = (id: ActivityTab): string | null =>
    id === "blocklist"
      ? blocklistFirstPage
        ? String(blocklistFirstPage.total)
        : null
      : countLabel(counts.data?.[id]);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.search = "";
    if (tab !== "active") url.searchParams.set("tab", tab);
    if (filters.text.trim()) url.searchParams.set("q", filters.text.trim());
    if (filters.domain) url.searchParams.set("domain", filters.domain);
    if (filters.entity.trim()) url.searchParams.set("entity", filters.entity.trim());
    if (filters.phase) url.searchParams.set("phase", filters.phase);
    if (filters.state.trim()) url.searchParams.set("state", filters.state.trim());
    if (filters.client.trim()) url.searchParams.set("client", filters.client.trim());
    if (filters.representation.trim())
      url.searchParams.set("representation", filters.representation.trim());
    if (expanded) url.searchParams.set("open", expanded);
    if (heldOnly) url.searchParams.set("held", "1");
    replaceUrl(url);
  }, [filters, tab, expanded, heldOnly, replaceUrl]);

  // OP004: an item opened from a link scrolls into view once its row has rendered.
  const [scrolledTo, setScrolledTo] = useState<string | null>(null);
  useEffect(() => {
    if (!initial.open || scrolledTo === initial.open || !list.data) return;
    if (!list.data.items.some((item) => item.id === initial.open)) return;
    document.getElementById(`activity-row-${initial.open}`)?.scrollIntoView({ block: "center" });
    setScrolledTo(initial.open);
  }, [initial.open, list.data, scrolledTo]);

  useEffect(() => {
    // Audit W1: one trailing refetch per window and only for status changes; progress ticks are
    // patched into the cached rows, progress-only domain events wait for the bounded fallback poll.
    const refresh = createTrailingCoalescer(() => {
      void queryClient.invalidateQueries({ queryKey: ["activity"] });
    });
    const tracker = new JobStatusTracker();
    // MA029: progress ticks land in the cache once per batch window, latest value per job.
    const progress = createLiveBatcher<LiveJobChange>(
      (changes) => {
        notifyManager.batch(() => {
          for (const change of changes) patchActivityJobProgress(queryClient, change);
        });
      },
      (change) => change.jobId
    );
    const onJob = (event: MessageEvent): void => {
      const change = parseJobChange(event.data);
      if (!change) return;
      if (tracker.classify(change) === "progress") progress.push(change);
      else refresh.schedule();
    };
    const onActivity = (event: MessageEvent): void => {
      tabTitleNotifier()?.note(event.data);
      if (!isProgressOnlyActivityEvent(event.data)) refresh.schedule();
    };
    // a (re)connect may have missed transitions: refresh once on every open
    const close = openLiveEventStream(
      `${API_V1}/events/stream`,
      { job: onJob, activity: onActivity },
      () => refresh.schedule()
    );
    return () => {
      refresh.cancel();
      progress.cancel();
      close();
    };
  }, [queryClient]);

  const liveState = useSyncExternalStore(liveConnection.subscribe, liveConnection.getSnapshot, () => "idle" as const);
  const live = liveIndicatorText(liveState);
  // OP124: when the stream returns after a real gap, say briefly how long the page was without it
  const [interruptedAt, setInterruptedAt] = useState<number | null>(null);
  const [reconnected, setReconnected] = useState<string | null>(null);
  useEffect(() => {
    if (liveState === "interrupted") {
      setInterruptedAt((current) => current ?? Date.now());
      return;
    }
    if (liveState !== "live" || interruptedAt == null) return;
    setReconnected(reconnectedNotice(interruptedAt));
    setInterruptedAt(null);
  }, [liveState, interruptedAt]);
  useEffect(() => {
    if (!reconnected) return;
    const timer = window.setTimeout(() => setReconnected(null), 8000);
    return () => window.clearTimeout(timer);
  }, [reconnected]);
  // OP002: a stop is usually the start of a replacement, so the next steps are offered right away
  const [afterCancel, setAfterCancel] = useState<AfterCancel | null>(null);
  const command = useMutation({
    mutationFn: ({ action }: { action: ActivityAction; title: string | undefined; item?: ActivityItem }) =>
      api(action.command!, { method: "POST" }),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["activity"] });
      if (variables.action.kind === "CANCEL" && variables.item) setAfterCancel(afterCancelFor(variables.item));
    },
  });
  const replace = useMutation({
    mutationFn: async (next: AfterCancel) => {
      if (next.grabRef)
        await api("/blocklist", {
          method: "POST",
          body: JSON.stringify({ grabId: next.grabRef, reason: t("afterCancel.blockReason") }),
        });
      await api("/search/acquire", { method: "POST", body: JSON.stringify({ resourceRef: next.entityRef }) });
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ["activity"] }),
  });
  // OP001: stopping work is never one misclick away; the question names what happens.
  const [stopRequests, setStopRequests] = useState<Record<string, number>>({});
  const runCommand = async (action: ActivityAction, title?: string, item?: ActivityItem): Promise<void> => {
    if (list.isError && isReadAccessRefusal(list.error)) return;
    const itemId = item?.id;
    if (
      action.kind === "CANCEL" &&
      !(await confirmAction(t("activityCenter.cancel.confirm"), {
        confirmLabel: t("activityCenter.cancel.stop"),
        cancelLabel: t("activityCenter.cancel.keep"),
      }))
    )
      return;
    if (action.kind === "CANCEL" && itemId) setStopRequests((current) => ({ ...current, [itemId]: Date.now() }));
    setAfterCancel(null);
    replace.reset();
    command.mutate({ action, title, ...(item ? { item } : {}) });
  };
  const changeFilters = (next: Filters): void => {
    setFilters(next);
    setCursorStack([null]);
    setExpanded(null);
  };
  const changeTab = (next: ActivityTab): void => {
    setTab(next);
    setCursorStack([null]);
    setExpanded(null);
  };
  const rows = list.data?.items ?? [];
  // MA081: on a tablet the open item's detail stands beside the list
  const split = useTabletSplit();
  const sideItem = split ? selectedRow(rows, expanded) : null;
  const backHref = contextEntityHref(rows, filters.entity);
  const refused = command.isError
    ? refusedCommandText(
        command.variables?.action,
        command.variables?.title,
        command.error instanceof Error ? command.error.message : null
      )
    : null;
  const history = tab === "history";
  // OP018: which columns this device shows; the choice is kept per browser
  const [columns, toggleColumn] = useColumnSet("mediarr.activity.columns", activityColumns());
  const exportCsv = useMutation({
    mutationFn: async (): Promise<number> => {
      const items: ActivityItem[] = [];
      let next: string | null = null;
      do {
        const query = new URLSearchParams(queryString(filters, next));
        query.set("limit", "100");
        const page: ActivityListResponse = await api<ActivityListResponse>(`/activity/history?${query.toString()}`);
        items.push(...page.items);
        next = page.page.hasMore ? page.page.cursor : null;
      } while (next && items.length < ACTIVITY_EXPORT_LIMIT);
      downloadCsv(activityExportFileName(), activityCsv(items.slice(0, ACTIVITY_EXPORT_LIMIT)));
      return Math.min(items.length, ACTIVITY_EXPORT_LIMIT);
    },
  });
  // OP070: in Attention, several failed releases of one title sit under one heading
  const segments =
    tab === "attention"
      ? groupAttentionByEntity(rows)
      : rows.map((item) => ({ kind: "row" as const, item }));
  // VI080: History reads per day, with "Today", "Yesterday" and then the date above each day
  const dayStarts = new Map<string, string>();
  if (history) {
    let previousDay: string | null = null;
    for (const item of rows) {
      const day = activityDayKey(item.completedAt ?? item.updatedAt);
      if (day && day !== previousDay) dayStarts.set(item.id, day);
      previousDay = day ?? previousDay;
    }
  }
  const dayLabel = (day: string): string => {
    const kind = activityDayKind(day);
    return kind === "today" ? t("activityView.day.today") : kind === "yesterday" ? t("activityView.day.yesterday") : formatDate(day);
  };
  // OP005: failures that share one cause get one action for all their titles
  const causes = tab === "attention" ? groupAttentionByCause(rows) : [];
  const retryCause = useMutation({
    mutationFn: async (refs: string[]) => {
      let started = 0;
      for (const resourceRef of refs) {
        await api("/search/acquire", { method: "POST", body: JSON.stringify({ resourceRef }) });
        started += 1;
      }
      return started;
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ["activity"] }),
  });
  const retryAll = async (cause: { label: string; resourceRefs: string[] }) => {
    if (
      !(await confirmAction(
        t("activityGroups.retryConfirm", { count: cause.resourceRefs.length, cause: cause.label }),
        { confirmLabel: t("activityGroups.retryAll"), cancelLabel: t("activityCenter.cancel.keep") }
      ))
    )
      return;
    retryCause.mutate(cause.resourceRefs);
  };

  return (
    <div className="mx-auto max-w-[96rem] px-4 pb-16 md:px-7">
      <PageHeader
        eyebrow={t("activityCenter.eyebrow")}
        title={t("activityCenter.title")}
        subtitle={t("activityCenter.subtitle")}
      />
      {/* FS074: recorded upgrades imported since the last look */}
      <UpgradeSuccessNotice />
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-b border-rule">
        <div onKeyDown={(event) => onRovingKeyDown(event, true)} role="tablist" aria-label={t("activityCenter.view")} className="flex max-w-full gap-1 overflow-x-auto">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              role="tab"
              id={`${tabsId}-${entry.id}`}
              aria-controls={`${tabsId}-panel`}
              data-roving=""
              tabIndex={tab === entry.id ? 0 : -1}
              aria-selected={tab === entry.id}
              onClick={() => changeTab(entry.id)}
              className={`shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-meta font-medium ${tab === entry.id ? "border-accent text-ink" : "border-transparent text-ink-3 hover:text-ink"}`}
            >
              {t(entry.label)}
              {tabCount(entry.id) !== null && (
                <span className={`ml-1.5 ${tab === entry.id ? "text-ink-2" : "text-ink-3"}`}>{tabCount(entry.id)}</span>
              )}
            </button>
          ))}
        </div>
        {/* OP006: a plain connection word and when the list last changed, not transport jargon */}
        <p className="flex items-center gap-2 pb-2 text-meta text-ink-3">
          <StateChip tone={live.tone}>{live.label}</StateChip>
          {reconnected && <span role="status">{reconnected}</span>}
          {list.dataUpdatedAt > 0 && (
            <span>{t("activityView.lastUpdate", { time: formatClockTime(list.dataUpdatedAt) })}</span>
          )}
        </p>
      </div>
      <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`} tabIndex={0}>
      {/* SN118: only what Observe (or another runtime hold) kept Mediarr from doing */}
      {tab !== "blocklist" && (
        <div className="mt-3">
          <Toggle id="activity-held-only" label={t("sn118.toggle")} checked={heldOnly} onChange={setHeldOnly} />
        </div>
      )}
      {tab === "blocklist" ? (
        <BlocklistPanel />
      ) : heldOnly ? (
        <HeldBackActivity />
      ) : (
      <>
      <div className="mt-4 space-y-2">
        {filters.entity ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-panel border border-accent/40 bg-accent/5 px-3 py-2">
            <p className="min-w-0 text-meta text-ink-2">
              {t("activityCenter.context")}{" "}
              <code className="break-all text-meta text-ink">{filters.entity}</code>
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {/* OP021: the way back to the item this context came from */}
              {backHref && (
                <a className="text-meta text-accent underline hover:opacity-90" href={backHref}>
                  {t("activityView.context.back")}
                </a>
              )}
              <Button variant="ghost" onClick={() => changeFilters({ ...filters, entity: "" })}>
                {t("activityCenter.context.clear")}
              </Button>
            </div>
          </div>
        ) : null}
        <FilterBar
          filters={filters}
          onChange={changeFilters}
          onClear={() => changeFilters(EMPTY_FILTERS)}
        />
        {history && (
          // OP022: the filtered history leaves as a CSV file
          <div className="flex flex-wrap items-center justify-end gap-2">
            {exportCsv.isSuccess && (
              <span role="status" className="text-meta text-ink-3">
                {t("activityExport.done", { count: exportCsv.data })}
              </span>
            )}
            {exportCsv.isError && (
              <span role="alert" className="text-meta text-danger">
                {(exportCsv.error as Error).message}
              </span>
            )}
            <Button variant="secondary" disabled={exportCsv.isPending || isReadAccessRefusal(list.error)} onClick={() => exportCsv.mutate()}>
              {exportCsv.isPending ? t("activityExport.busy") : t("activityExport.button")}
            </Button>
          </div>
        )}
      </div>
      {afterCancel && !isReadAccessRefusal(list.error) && (
        <div
          role="status"
          className="mt-4 flex flex-wrap items-center gap-2 border-t border-rule py-4 text-ui"
        >
          <span className="min-w-0 flex-1">
            <span className="font-medium">{afterCancel.title}</span>{" "}
            <span className="text-ink-2">{t("afterCancel.stopped")}</span>
          </span>
          {replace.isSuccess ? (
            <span className="text-meta text-ink-2">{t("afterCancel.searching")}</span>
          ) : (
            <>
              <Button
                variant="secondary"
                onClick={() => router.history.push(`/explorer?resourceRef=${encodeURIComponent(afterCancel.entityRef)}`)}
              >
                {t("afterCancel.otherRelease")}
              </Button>
              <Button variant="secondary" disabled={replace.isPending} onClick={() => replace.mutate(afterCancel)}>
                {afterCancel.grabRef ? t("afterCancel.blockAndSearch") : t("afterCancel.searchAgain")}
              </Button>
            </>
          )}
          <Button variant="ghost" onClick={() => setAfterCancel(null)}>
            {replace.isSuccess ? t("afterCancel.close") : t("afterCancel.nothing")}
          </Button>
          {replace.isError && (
            <span role="alert" className="w-full text-meta text-danger">
              {(replace.error as Error).message}
            </span>
          )}
        </div>
      )}
      {command.isError && refused && (
        <div className="mt-4">
          {/* OP013: which action failed on which item, the server's reason, and a way to close it */}
          <DiagnosticBanner code="COMMAND_REFUSED" title={refused.title}>
            {refused.body}
            <span className="mt-2 block">
              <Button variant="ghost" onClick={() => command.reset()}>
                {t("activityView.refused.dismiss")}
              </Button>
            </span>
          </DiagnosticBanner>
        </div>
      )}
      <div className={sideItem ? "mt-4 grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-3" : ""}>
      <div className={`${sideItem ? "" : "mt-4 "}overflow-x-auto rounded-panel border border-rule bg-canvas`}>
        {list.isError && list.data !== undefined && <QueryErrorState error={list.error} onRetry={() => void list.refetch()} />}
        {list.isPending ? (
          <p className="p-8 text-center text-ui text-ink-3">
            {t("activityCenter.loading")}
          </p>
        ) : list.data === undefined ? (
          <div className="p-4">
            <DiagnosticBanner code="ACTIVITY_UNAVAILABLE" title={t("activityCenter.unavailable")}>
              {t("activityCenter.unavailableHint")}
            </DiagnosticBanner>
            <div className="mt-3 flex justify-end">
              <Button variant="secondary" onClick={() => void list.refetch()}>
                {t("activityCenter.retry")}
              </Button>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <>
          <EmptyState
            title={
              tab === "active"
                ? t("activityCenter.empty.active")
                : tab === "history"
                  ? t("activityCenter.empty.history")
                  : t("activityCenter.empty.attention")
            }
            description={
              tab === "active"
                ? t("activityCenter.empty.activeHint")
                : t("activityCenter.empty.otherHint")
            }
          />
          {tab === "active" && !hasActiveFilters(filters) && cursorStack.length === 1 && (
            <RecentCompletions onOpen={(id) => {
              setTab("history");
              setCursorStack([null]);
              setExpanded(id);
            }} />
          )}
          </>
        ) : (
          <>
          {causes.length > 0 && (
            <ul className="mb-3 flex flex-wrap gap-2" aria-label={t("activityGroups.causes")}>
              {causes.map((cause) => (
                <li
                  key={cause.code}
                  className="flex flex-wrap items-center gap-2 border-t border-rule py-4 text-ui"
                >
                  <span>{t("activityGroups.causeCount", { count: cause.count, cause: cause.label })}</span>
                  {cause.resourceRefs.length > 0 && (
                    <Button
                      variant="secondary"
                      disabled={retryCause.isPending}
                      onClick={() => void retryAll(cause)}
                    >
                      {t("activityGroups.retryAll")}
                    </Button>
                  )}
                </li>
              ))}
              {retryCause.isSuccess && (
                <li role="status" className="self-center text-meta text-ink-2">
                  {t("activityGroups.retryStarted", { count: retryCause.data })}
                </li>
              )}
              {retryCause.isError && (
                <li role="alert" className="self-center text-meta text-danger">
                  {(retryCause.error as Error).message}
                </li>
              )}
            </ul>
          )}
          <div className="px-3 pt-2">
            <ColumnPicker columns={activityColumns()} visible={columns} onToggle={toggleColumn} />
          </div>
          <table className={`w-full border-collapse text-left ${columns.size >= 9 ? "min-w-[82rem]" : "min-w-[56rem]"}`}>
            <thead>
              <tr className="border-b border-rule bg-raised text-label uppercase tracking-label text-ink-3">
                <th className="px-3 py-2">{t("activityCenter.col.entity")}</th>
                {columns.has("representation") && <th className="px-3 py-2">{t("activityCenter.col.representation")}</th>}
                <th className="px-3 py-2">{t("activityCenter.col.phase")}</th>
                {columns.has("progress") && <th className="px-3 py-2">
                  {history ? t("activityView.col.duration") : t("activityCenter.col.progress")}
                </th>}
                {columns.has("client") && <th className="px-3 py-2">{t("activityCenter.col.client")}</th>}
                {columns.has("source") && <th className="px-3 py-2">{t("activityCenter.col.source")}</th>}
                {columns.has("status") && <th className="px-3 py-2">{t("activityCenter.col.status")}</th>}
                {columns.has("eta") && <th className="px-3 py-2">
                  {history ? t("activityView.col.outcome") : t("activityCenter.col.eta")}
                </th>}
                {columns.has("updated") && <th className="px-3 py-2">{t("activityCenter.col.updated")}</th>}
                <th className="px-3 py-2 text-right">{t("activityCenter.col.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {segments.map((segment) =>
                segment.kind === "header" ? (
                  <tr key={`group:${segment.header.entityRef}`} className="border-b border-rule bg-raised">
                    <th colSpan={columns.size} scope="rowgroup" className="px-3 py-2 text-left text-ui font-semibold">
                      {t("activityGroups.entityHeader", {
                        title: segment.header.title,
                        count: segment.header.count,
                      })}
                    </th>
                  </tr>
                ) : (
                  <Fragment key={segment.item.id}>
                    {dayStarts.has(segment.item.id) && (
                      <tr data-day-header="" className="border-b border-rule bg-raised">
                        <th colSpan={columns.size} scope="rowgroup" className="px-3 py-1.5 text-left text-meta font-semibold text-ink-2">
                          {dayLabel(dayStarts.get(segment.item.id)!)}
                        </th>
                      </tr>
                    )}
                    <ActivityRow
                      item={segment.item}
                      expanded={expanded === segment.item.id}
                      history={history}
                      cols={columns}
                      stopRequestedAt={stopRequests[segment.item.id]}
                      onToggle={() => setExpanded(expanded === segment.item.id ? null : segment.item.id)}
                      onCommand={(action) => void runCommand(action, segment.item.entityTitle, segment.item)}
                      detailInline={!split}
                    />
                  </Fragment>
                )
              )}
            </tbody>
          </table>
          </>
        )}
      </div>
      {sideItem && (
        <aside
          aria-label={t("tabletSplit.detailFor", { title: sideItem.entityTitle })}
          className="sticky top-[calc(var(--app-header-height,0px)+0.75rem)] max-h-[calc(100dvh-var(--app-header-height,0px)-var(--strip-height)-1.5rem)] overflow-y-auto rounded-panel border border-rule bg-raised p-4"
        >
          <div className="mb-2 flex items-start justify-between gap-2">
            <h2 className="min-w-0 break-words text-ui font-semibold">{sideItem.entityTitle}</h2>
            <Button variant="ghost" onClick={() => setExpanded(null)}>{t("activityCenter.close")}</Button>
          </div>
          <ActivityDetailPanel
            id={sideItem.id}
            item={sideItem}
            onCommand={(action) => void runCommand(action, sideItem.entityTitle, sideItem)}
          />
        </aside>
      )}
      </div>
      <div className="mt-4 flex items-center justify-between">
        <Button
          variant="ghost"
          disabled={cursorStack.length === 1}
          onClick={() => {
            setCursorStack((stack) => stack.slice(0, -1));
            setExpanded(null);
          }}
        >
          {t("activityCenter.page.previous")}
        </Button>
        <span className="text-meta text-ink-3">
          {(
            pageRangeText(cursorStack.length, 50, list.data?.items.length ?? 0, counts.data?.[tab])) ||
            t("activityCenter.page.info", { page: cursorStack.length })}
        </span>
        <Button
          variant="secondary"
          disabled={!list.data?.page.hasMore || !list.data.page.cursor}
          onClick={() => {
            setCursorStack((stack) => [...stack, list.data!.page.cursor]);
            setExpanded(null);
          }}
        >
          {t("activityCenter.page.next")}
        </Button>
      </div>
      </>
      )}
      </div>
    </div>
  );
}
