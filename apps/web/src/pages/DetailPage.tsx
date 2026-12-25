import { RememberObserveAction } from "../components/ObserveIntents.js";
import { LetterboxdDiaryFacts } from "../components/LetterboxdImport.js";
import { formatDuration } from "../lib/stuck-tasks.js";
import { statusLabel } from "../lib/status-catalog.js";
import { LocalMovieExtras } from "../components/LocalMovieExtras.js";
import { VersionPurposes } from "../components/VersionPurposes.js";
import { VideoUpgradeProtection } from "../components/VideoUpgradeProtection.js";
import { UpgradeStopExplanation } from "../components/UpgradeStopExplanation.js";
import { VideoUpgradeHistory } from "../components/VideoUpgradeHistory.js";
import { MediaServerTitleEvidence } from "../components/MediaServerTitleEvidence.js";
import { AdminTitleInsights } from "../components/TitleInsights.js";
import { HeroLanguageEvidence } from "../components/HeroLanguageEvidence.js";
import { DetailVersionSection } from "../components/DetailVersionSection.js";
import { VideoSearchTitlesAction } from "../components/VideoSearchTitlesAction.js";
import { TdarrVersions } from "../components/TdarrVersions.js";
import { heroFileSummary } from "../lib/hero-summary.js";
import { TitleFacts } from "../components/TitleFacts.js";
import { useSession, canOperate } from "../auth.js";
import { MediaSearchActions } from "../components/MediaSearchActions.js";
import { MediaFileDetails, type MediaFile } from "../components/MediaFileDetails.js";
import { EditionFileTabs } from "../components/EditionFileTabs.js";
import { versionSizes } from "../lib/version-sizes.js";
import { heroCollections } from "../lib/hero-collections.js";
import { MediaHistory } from "../components/MediaHistory.js";
import { ArrHistoryPanel } from "../components/ArrHistoryImport.js";
import { Fragment, useState } from "react";
import { titleProvenance } from "../lib/file-provenance.js";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, isApiNotFoundError } from "../lib/api.js";
import { invalidateVideoMonitoring } from "../lib/video-monitoring-cache.js";
import { RemovedTitleNotice } from "../components/RemovedTitleNotice.js";
import { ShadowTitleDecisions } from "../components/ShadowTitleDecisions.js";
import { formatBytes, formatDate, formatDateTime, formatRelative } from "../lib/format.js";
import { knownListRow, type KnownRow } from "../lib/known-row.js";
import { t } from "../i18n/messages.js";
import { announce, monitorAnnouncement } from "../lib/announce.js";

/** MA103: what a saved monitoring toggle says aloud. */
const MONITOR_WORDS = () => ({ on: t("announce.monitorOn"), off: t("announce.monitorOff") });
import {
  Breadcrumb,
  DetailHero,
  DisclosureSection,
  LedgerRow,
  QueryErrorState,
  SectionLabel,
  StateChip,
  type StateTone,
  ActionMenu,
  WatchChip,
  ActionMenuSection,
  ReelMeter,
} from "../components/ui/index.js";
import { watchBadge } from "../lib/watch-state.js";
import { activeTransfer, progressPercent, stuckTransfer, transferLabel } from "../lib/active-transfer.js";
import { cutoffLabel } from "../lib/cutoff-label.js";
import { UiIcon } from "../components/UiIcon.js";
import { localizedOverview } from "../lib/localized-overview.js";
import { readUiLocale } from "../i18n/locale.js";
import { RepresentationPanel, type RepRow } from "../components/RepresentationPanel.js";
import { EditRepresentationSetup } from "../components/EditRepresentationSetup.js";
import { EditLibraryMetadata } from "../components/EditLibraryMetadata.js";
import { EditLibraryTags } from "../components/EditLibraryTags.js";
import { MovieFileAssignments } from "../components/MovieFileAssignments.js";
import { PreviewRename } from "../components/PreviewRename.js";
import { RenameDriftSection } from "../components/RenameDriftSection.js";
import { HeldGrabs } from "../components/HeldGrabs.js";
import { HeroPath, useTitleTransfers, type TransferActivity } from "../components/HeroPath.js";
import { readHeldAcquisitions } from "../lib/held-grabs.js";
import { MoveRootFolder } from "../components/MoveRootFolder.js";
import { ArtworkSelectionAction } from "../components/ArtworkSelectionAction.js";
import {
  DecisionAudit,
  type DecisionRankingView,
  type DecisionReplayability,
} from "../components/DecisionAudit.js";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { TitleRefreshButton } from "../components/TitleRefreshButton.js";
import { MovieFollowSwitch } from "../components/MovieFollowSwitch.js";
import { WhyPanel } from "../components/WhyPanel.js";
import { RelatedMedia, RelatedMediaLinkAction } from "../components/RelatedMedia.js";
import { MovieAvailabilityControl } from "../components/MovieAvailabilityControl.js";
import { heroReleaseDates, type MovieAvailability } from "../lib/movie-availability.js";
import { hasActiveRepresentation, pollWhileActive } from "../lib/polling.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { movieStatusSentence } from "../lib/status-sentence.js";

interface RepresentationState {
  slot: string;
  label: string;
  monitored: boolean;
  required: boolean;
  status:
    | "desired"
    | "present"
    | "missing"
    | "searching"
    | "downloading"
    | "imported"
    | "upgradable"
    | "retired";
  quality: string | null;
  filePath: string | null;
  sizeBytes: number | null;
  rootPath: string | null;
  clientTag: string | null;
  /** FS067 — the slot policy's cutoff and whether the current file meets it. */
  cutoff?: { quality: string; met: boolean; upgradesAllowed: boolean } | null;
}

/** The movie's representation slots; the panel and the hero share this query (one request). */
function useMovieRepresentations(movieId: string) {
  return useQuery({
    queryKey: ["movie-representations", movieId],
    queryFn: () =>
      api<{ profile: string | null; representations: RepresentationState[] }>(
        `/movies/${movieId}/representations`.replace("/movies/", "/library/movie/")
      ),
    refetchInterval: pollWhileActive(hasActiveRepresentation, 8000),
  });
}

/** FS067 — "Cutoff Bluray-2160p met" or "Upgrade possible to Bluray-2160p" next to the state. */
function HeroCutoff({ movieId }: { movieId: string }) {
  const reps = useMovieRepresentations(movieId);
  const withCutoff = (reps.data?.representations ?? []).filter(
    (r): r is RepresentationState & { cutoff: NonNullable<RepresentationState["cutoff"]> } =>
      Boolean(r.filePath && r.cutoff && r.monitored)
  );
  if (withCutoff.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {withCutoff.map((r) => (
        // VI028: a short ladder, current quality to the cutoff target, with a tick once it is met
        <p
          key={r.slot}
          className="inline-flex flex-wrap items-center gap-1 text-meta"
        >
          <span className="sr-only">
            {withCutoff.length > 1 ? `${r.label}: ` : ""}
            {cutoffLabel(r.cutoff)}
          </span>
          <span aria-hidden="true" className="inline-flex flex-wrap items-center gap-1">
            {withCutoff.length > 1 ? <span className="text-ink-3">{r.label}</span> : null}
            <span className="rounded-control border border-rule bg-raised px-1.5 py-0.5 text-ink-2">
              {r.quality ?? "?"}
            </span>
            {r.quality !== r.cutoff.quality && (
              <>
                <UiIcon name="arrow_forward" className="text-meta text-ink-3" />
                <span
                  className={`rounded-control border px-1.5 py-0.5 ${r.cutoff.met ? "border-rule bg-raised text-ink-2" : "border-accent/50 bg-accent-muted text-ink"}`}
                >
                  {r.cutoff.quality}
                </span>
              </>
            )}
            <UiIcon
              name={r.cutoff.met ? "check_circle" : r.cutoff.upgradesAllowed ? "arrow_upward" : "block"}
              className={`text-meta ${r.cutoff.met ? "text-success" : r.cutoff.upgradesAllowed ? "text-info" : "text-ink-3"}`}
            />
          </span>
        </p>
      ))}
    </div>
  );
}

/** FS021 — cinema, digital and physical dates in the hero, the one the movie waits for marked. */
function HeroReleaseDates({ availability }: { availability: MovieAvailability | null | undefined }) {
  const dates = heroReleaseDates(availability);
  if (!dates) return null;
  return (
    <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-meta" aria-label={t("detail.releaseDates.label")}>
      {dates.map((d) => (
        <div key={d.kind} className={d.chosen ? "font-semibold text-ink" : "text-ink-3"}>
          <dt className="inline">{t(`detail.releaseDates.${d.kind}`)} </dt>
          <dd className="inline">
            {d.date ? formatDate(d.date) : "—"}
            {d.chosen ? <UiIcon name="flag" className="ml-0.5 text-meta text-accent" /> : null}
          </dd>
        </div>
      ))}
      {availability?.releaseDates?.region ? (
        <div className="text-ink-3">{t("detail.releaseDates.region", { region: availability.releaseDates.region })}</div>
      ) : null}
    </dl>
  );
}

/** Representations panel (M21): per-representation state + independent monitor/search actions.
 * The rendering + status logic now lives in the domain-agnostic RepresentationPanel (M39), shared
 * with audiobooks — this maps movie slots onto the shared contract only. */
function RepresentationsPanel({ movieId, files }: { movieId: string; files: readonly MediaFile[] }) {
  const session = useSession();
  const mode = useObserveMode();
  const canMutate = session.data?.user.role === "admin" && mode.isSuccess && !mode.data.observe;
  // a slot search is operational: operators may run it (TODO 322); monitoring stays admin-only
  const canSearch = canOperate(session.data?.user.role) && mode.isSuccess && !mode.data.observe;
  const qc = useQueryClient();
  const reps = useMovieRepresentations(movieId);
  const search = useMutation({
    mutationFn: (slot: string) =>
      api(`/library/movie/${movieId}/representations/${slot}/search`, { method: "POST" }),
  });
  const monitor = useMutation({
    mutationFn: (input: { slot: string; monitored: boolean }) =>
      api(`/library/movie/${movieId}/representations/${input.slot}/monitor`, {
        method: "PUT",
        body: JSON.stringify({ monitored: input.monitored }),
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["movie-representations", movieId] }),
  });

  const list = reps.data?.representations ?? [];
  // a single "default" slot is a plain movie — don't show the multi-version panel
  if (list.length <= 1 && list[0]?.slot === "default") return null;

  // FS066: space per version and for the title
  const sizes = versionSizes(list, files);
  const rows: RepRow[] = list.map((r) => ({
    key: r.slot,
    sizeBytes: sizes.bySlot.get(r.slot) ?? null,
    label: r.label,
    status: r.status,
    monitored: r.monitored,
    quality: r.quality,
    filePath: r.filePath,
    detail: r.rootPath,
    can: { search: canSearch && reps.isSuccess && !reps.isFetching, monitor: canMutate && reps.isSuccess && !reps.isFetching },
  }));

  return (
    <>
      {reps.isPending && <p className="text-ui text-ink-3">{t("common.loading")}</p>}
      {reps.isError && <QueryErrorState error={reps.error} onRetry={() => void reps.refetch()} />}
      {search.isError && <QueryErrorState error={search.error} />}
      {search.isSuccess && <p role="status" className="text-ui text-success">{t("takeoverPanel.searchQueuedCheckActivityFor")}</p>}
      {monitor.isSuccess && <p role="status" className="text-ui text-success">{t("libraryCard.monitorSaved")}</p>}
      {monitor.isError && <QueryErrorState error={monitor.error} />}
      <RepresentationPanel
        title={t("detail.representations")}
        profile={reps.data?.profile ?? null}
        rows={rows}
        totalBytes={sizes.totalBytes}
        handlers={{
          onSearch: (slot) => { monitor.reset(); search.mutate(slot); },
          onMonitorToggle: (slot, monitored) => { search.reset(); monitor.mutate({ slot, monitored }); },
          pending: search.isPending || monitor.isPending,
        }}
      />
      {/* FS065: a purpose name per version instead of a slot code */}
      {reps.data?.profile && (
        <VersionPurposes
          domain="movie"
          profileName={reps.data.profile}
          canMutate={canMutate}
          invalidateKey={["movie-representations", movieId]}
        />
      )}
      <TdarrVersions
        movieId={movieId}
        slots={(reps.data?.representations ?? []).filter((r) => !r.filePath).map((r) => r.slot)}
        observe={!mode.isSuccess || mode.data.observe}
      />
    </>
  );
}

interface Presentation {
  posterUrl: string | null;
  backdropUrl: string | null;
  overview: string | null;
  /** Older servers omit it; every value inside may be empty. */
  facts?: {
    genres: string[];
    runtimeMinutes: number | null;
    tagline: string | null;
    /** VI034 — optional for older servers */
    originalTitle?: string | null;
  };
  /** FS024 — how many related-media links the title has (optional for older servers) */
  relationCount?: number;
  /** ST122: copied Radarr/Sonarr history exists for this title */
  arrHistory?: boolean;
  /** FS113 — collections the movie belongs to (optional for older servers) */
  collections?: unknown;
  /** FS022 — optional for older servers. */
  overviewNl?: string | null;
}

interface MovieAggregate extends Presentation {
  letterboxdDiary?: unknown;
  identityId: string;
  representationProfileId: string | null;
  title: string;
  year: number | null;
  monitored: boolean;
  availability?: MovieAvailability | null;
  /** FE001: absent when no enabled media server reported this movie */
  watchState?: "watched" | "unwatched";
  /** VI035: the media server's latest play of this movie, when it reports one */
  lastPlayedAt?: string;
  editions: { id: string; name: string | null; isDefault: boolean; monitored?: boolean | null; files: MediaFile[] }[];
  /** ST041: grabs waiting for their delay window (absent on older servers) */
  heldAcquisitions?: unknown;
}
interface SeriesAggregate extends Presentation {
  identityId: string;
  representationProfileId: string | null;
  title: string;
  year: number | null;
  monitored: boolean;
  seasons: {
    seasonNumber: number;
    monitored: boolean;
    episodes: {
      identityId: string;
      episodeNumber: number;
      absoluteNumber?: number | null;
      title: string | null;
      airDate: string | null;
      monitored: boolean;
      files: MediaFile[];
    }[];
  }[];
}
interface Attempt {
  id: string;
  trigger: string;
  plan: {
    indexerName: string;
    queries: { query: Record<string, unknown>; strategy: string }[];
    skipped: { reason: string; retryAt: string | null } | null;
  }[];
  dispatched: number;
  skipped: number;
  results: number;
  groups: number;
  durationMs: number;
  outcome: string;
  startedAt: string;
}
interface Decision {
  id: string;
  winnerTitle: string | null;
  decidedAt: string;
  policyVersion?: string | null;
  ranking?: DecisionRankingView | null;
  replay?: DecisionReplayability;
  candidates: {
    title: string;
    indexers: string[];
    quality: string;
    formatScore: number;
    rejections: string[];
    pending: boolean;
    accepted: boolean;
    sizeBytes: number | null;
    seeders: number | null;
  }[];
}

/** Soulseek is a PEER/FILE source — never rendered as a torrent release (source-specific fields). */
interface SoulseekCandidate {
  id: string;
  source: "soulseek";
  peer: string;
  folder: string;
  uploadSpeed: number | null;
  queueLength: number | null;
  hasFreeUploadSlot: boolean;
  audioFileCount: number;
  totalSizeBytes: number;
  completeness: {
    matchedTracks: number;
    expectedTracks: number;
    complete: boolean;
    missingTracks: string[];
  } | null;
  peerScore: number;
  decision: "selected" | "rejected" | "pending";
  reason: string | null;
  capturedAt: string;
}

const CLIENT_ACCEPTED_STATUSES = new Set(["sent", "downloading", "completed", "imported"]);

export function isClientAcceptedStatus(status: string): boolean {
  return CLIENT_ACCEPTED_STATUSES.has(status);
}

const TRANSFER_STATUS_TONE: Record<string, StateTone> = {
  pending: "info",
  dispatching: "warning",
  sent: "info",
  downloading: "downloading",
  completed: "importing",
  imported: "success",
  unknown: "warning",
  dispatch_unknown: "warning",
  reconciliation_required: "warning",
  failed: "blocked",
  abandoned: "blocked",
};

export function transferStatusTone(status: string): StateTone {
  return TRANSFER_STATUS_TONE[status] ?? "neutral";
}

export function TransferActivitySection({
  downloads,
  isPending,
  isError,
  error,
  onRetry,
}: {
  downloads: TransferActivity[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const chronological = [...downloads].sort(
    (left, right) => Date.parse(right.grabbedAt) - Date.parse(left.grabbedAt)
  );

  return (
    <section className="lg:col-span-2" aria-busy={isPending || undefined}>
      <SectionLabel trailing={isPending || isError ? undefined : String(chronological.length)}>
        {t("detail.transfers.title")}
      </SectionLabel>
      <p className="mb-2 text-meta text-ink-3">{t("detail.transfers.hint")}</p>
      {isPending ? (
        <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
      ) : isError ? (
        <QueryErrorState error={error} onRetry={onRetry} />
      ) : chronological.length === 0 ? (
        <p className="py-3 text-sm text-ink-3">{t("detail.transfers.empty")}</p>
      ) : (
        chronological.map((download) => (
          <LedgerRow
            key={download.id}
            state={
              <div className="flex flex-wrap items-center gap-2">
                {isClientAcceptedStatus(download.status) && (
                  <StateChip tone="success">{t("detail.transfers.accepted")}</StateChip>
                )}
                <StateChip tone={transferStatusTone(download.status)}>{download.status}</StateChip>
              </div>
            }
            metrics={formatDateTime(download.grabbedAt)}
          >
            <p className="truncate text-ui">{download.title}</p>
          </LedgerRow>
        ))
      )}
    </section>
  );
}

/** FS026 — a title that is on its way says so in its hero, with a way to the transfer. */
function HeroTransfer({ resourceRef }: { resourceRef: string }) {
  const transfers = useTitleTransfers(resourceRef);
  const stuck = stuckTransfer(transfers.data?.downloads ?? []);
  const active = activeTransfer(transfers.data?.downloads ?? []);
  if (stuck)
    // FS027: the file is already here but stuck before import; the title only looks missing
    return (
      <div className="mt-2 flex max-w-2xl flex-wrap items-center gap-x-3 gap-y-1 border-l-2 border-warning py-1 pl-3 text-meta">
        <UiIcon name="inventory_2" className="text-ui text-warning" />
        <span className="min-w-0 flex-1 text-ink">
          {t(stuck.kind === "import" ? "transfer.stuckImport" : "transfer.stuckReconcile", {
            when: formatRelative(stuck.since),
          })}
        </span>
        <Link
          to={stuck.kind === "import" ? "/workbench" : "/downloads"}
          className="font-medium text-accent underline-offset-4 hover:underline"
        >
          {t("transfer.resolve")}
        </Link>
      </div>
    );
  if (!active) return null;
  const percent = progressPercent(active.progress);
  return (
    <div className="mt-2 flex max-w-md flex-wrap items-center gap-x-3 gap-y-1 text-meta">
      <StateChip tone={transferStatusTone(active.status)}>{transferLabel(active)}</StateChip>
      {percent !== null && active.status === "downloading" ? (
        <span className="w-32">
          <ReelMeter value={percent / 100} tone="downloading" label={active.title} />
        </span>
      ) : null}
      <Link to="/downloads" className="text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent">
        {t("transfer.openDownloads")}
      </Link>
    </div>
  );
}

/** G04 flagship: the "why didn't this download?" evidence, in context, no logs required. */
export function AcquisitionEvidence({ resourceRef }: { resourceRef: string }) {
  const attempts = useQuery({
    queryKey: ["attempts", resourceRef],
    queryFn: () =>
      api<{ attempts: Attempt[] }>(
        `/search/attempts?resourceRef=${encodeURIComponent(resourceRef)}`
      ),
  });
  const decisions = useQuery({
    queryKey: ["decisions", resourceRef],
    queryFn: () =>
      api<{ decisions: Decision[]; soulseekCandidates: SoulseekCandidate[] }>(
        `/decisions?resourceRef=${encodeURIComponent(resourceRef)}`
      ),
  });
  const transfers = useTitleTransfers(resourceRef);
  const [openDecision, setOpenDecision] = useState<string | null>(null);

  return (
    <div className="mt-10 grid gap-x-16 gap-y-8 lg:grid-cols-2">
      <section>
        <SectionLabel>{t("detail.attempts.title")}</SectionLabel>
        {attempts.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : attempts.isError ? (
          <QueryErrorState error={attempts.error} onRetry={() => void attempts.refetch()} />
        ) : attempts.data.attempts.length === 0 ? (
          <p className="py-3 text-sm text-ink-3">{t("detail.attempts.empty")}</p>
        ) : (
          attempts.data.attempts.map((a) => (
            <div key={a.id} className="border-b border-rule py-3 last:border-b-0">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs text-ink-2">{formatDateTime(a.startedAt)}</span>
                <span className="text-meta text-ink-3">
                  {t("detailPage.ms", { trigger: statusLabel(a.trigger), dispatched: a.dispatched, t: t("detail.attempts.dispatched"), skipped: a.skipped, t2: t("detail.attempts.skipped"), results: a.results, t3: t("detail.attempts.results"), durationMs: formatDuration(a.durationMs) })}</span>
              </div>
              <ul className="mt-2 space-y-1">
                {a.plan.map((p) => (
                  <li
                    key={p.indexerName}
                    className="flex flex-wrap items-baseline gap-2 text-ui"
                  >
                    <span className="font-medium">{p.indexerName}</span>
                    {p.skipped ? (
                      <span className="text-meta text-warning">
                        {t("detail.attempts.skippedBecause")}: {p.skipped.reason}
                      </span>
                    ) : (
                      <span className="text-meta text-ink-3">
                        {p.queries
                          .map((q) => `${q.strategy}:${JSON.stringify(q.query).slice(0, 60)}`)
                          .join(" → ")}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </section>

      <section>
        <SectionLabel>{t("detail.decisions.title")}</SectionLabel>
        {decisions.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : decisions.isError ? (
          <QueryErrorState error={decisions.error} onRetry={() => void decisions.refetch()} />
        ) : decisions.data.decisions.length === 0 ? (
          <p className="py-3 text-sm text-ink-3">{t("detail.decisions.empty")}</p>
        ) : (
          decisions.data.decisions.map((d) => (
            <div key={d.id} className="border-b border-rule py-3 last:border-b-0">
              <button
                type="button"
                onClick={() => setOpenDecision(openDecision === d.id ? null : d.id)}
                aria-expanded={openDecision === d.id}
                className="flex w-full items-baseline justify-between gap-3 text-left"
              >
                <span className="truncate text-ui">
                  {d.winnerTitle ? (
                    <>
                      <StateChip tone="info">{t("detail.decisions.selected")}</StateChip>{" "}
                      <span className="font-medium">{d.winnerTitle}</span>
                    </>
                  ) : (
                    <StateChip tone="warning">{t("detail.decisions.noWinner")}</StateChip>
                  )}
                </span>
                <span className="shrink-0 text-meta text-ink-3">
                  {d.candidates.length} {t("detail.decisions.candidates")} ·{" "}
                  {formatDateTime(d.decidedAt)}
                </span>
              </button>
              {openDecision === d.id && (
                <DecisionAudit
                  id={d.id}
                  policyVersion={d.policyVersion ?? null}
                  ranking={d.ranking ?? null}
                  replay={d.replay ?? "legacy_snapshot"}
                />
              )}
              {openDecision === d.id && (
                <ul className="mt-2 space-y-2">
                  {d.candidates.map((c, i) => (
                    <li key={i} className="border-l-2 border-rule pl-3 text-ui">
                      <p className="truncate font-medium">{c.title}</p>
                      <p className="text-meta text-ink-3">
                        {t("detailPage.cfSeeders", { quality: c.quality, formatScore: c.formatScore, seeders: c.seeders ?? "?", value: c.sizeBytes ? formatBytes(c.sizeBytes) : "?", indexers: c.indexers.join(", ") })}
                      </p>
                      {c.accepted ? (
                        <StateChip tone="success">{t("detail.decisions.accepted")}</StateChip>
                      ) : c.pending ? (
                        <StateChip tone="info">{t("detail.decisions.pending")}</StateChip>
                      ) : (
                        c.rejections.map((r) => (
                          <p key={r} className="text-meta text-danger">
                            ✕ {r}
                          </p>
                        ))
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))
        )}

        {/* Soulseek peer candidates — SAME inspector, source-specific (peer/queue/speed/
            completeness), never disguised as torrent releases. */}
        {decisions.data && decisions.data.soulseekCandidates.length > 0 && (
          <div className="mt-6">
            <SectionLabel>{t("detail.decisions.soulseek")}</SectionLabel>
            <ul className="mt-2 space-y-2">
              {decisions.data.soulseekCandidates.map((c) => (
                <li key={c.id} className="border-l-2 border-rule pl-3 text-ui">
                  <p className="flex items-baseline gap-2">
                    <StateChip tone="info">{t("detailPage.soulseek")}</StateChip>
                    <span className="font-medium">{c.peer}</span>
                    {c.decision === "selected" ? (
                      <StateChip tone="success">{t("detail.decisions.accepted")}</StateChip>
                    ) : c.decision === "pending" ? (
                      <StateChip tone="info">{t("detail.decisions.pending")}</StateChip>
                    ) : null}
                  </p>
                  <p className="text-meta text-ink-3">
                    {t("detailPage.queueAudioPeerScore", { value: c.hasFreeUploadSlot ? t("detailPage.freeSlot") : t("detailPage.queued"), queueLength: c.queueLength ?? "?", value2: c.uploadSpeed != null
                      ? `${formatBytes(c.uploadSpeed)}/s`
                      : "? MB/s", audioFileCount: c.audioFileCount, formatBytes: formatBytes(c.totalSizeBytes), peerScore: c.peerScore })}
                  </p>
                  {c.completeness && (
                    <p className="text-meta text-ink-3">{t("detailPage.tracks", { matchedTracks: c.completeness.matchedTracks, expectedTracks: c.completeness.expectedTracks, value: c.completeness.complete
                        ? t("residual.complete_cce262")
                        : t("residual.missing_value0_793dbf", { value0: c.completeness.missingTracks.join(", ") }) })}
                    </p>
                  )}
                  {c.decision === "rejected" && c.reason && (
                    <p className="text-meta text-danger">✕ {c.reason}</p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
      <TransferActivitySection
        downloads={transfers.data?.downloads ?? []}
        isPending={transfers.isPending}
        isError={transfers.isError}
        error={transfers.error}
        onRetry={() => void transfers.refetch()}
      />
    </div>
  );
}

/** master TODO 174 — a detail page loads as the shape of a detail page, not as a line of text */
function DetailSkeleton({ known }: { known?: KnownRow | null }) {
  return (
    <div
      className="mx-auto px-5 pb-16 md:px-6 2xl:px-4"
      aria-busy="true"
      aria-label={t("common.loading")}
    >
      <div className="mt-8 flex animate-pulse gap-6 motion-reduce:animate-none">
        {known?.posterUrl ? (
          <img src={known.posterUrl} alt="" decoding="async" className="aspect-[2/3] w-40 shrink-0 rounded-panel bg-interactive object-cover" />
        ) : (
          <div className="aspect-[2/3] w-40 rounded-panel bg-interactive" />
        )}
        <div className="flex-1 space-y-3">
          {known ? (
            // MA025: drawn from an attribute, so the loading view never adds a second copy of the
            // title to the page text; the real heading arrives with the detail response.
            <span
              aria-hidden="true"
              data-known-title={known.year ? `${known.title} (${known.year})` : known.title}
              className="block text-heading font-semibold text-ink before:content-[attr(data-known-title)]"
            />
          ) : (
            <div className="h-6 w-2/3 rounded-control bg-interactive" />
          )}
          <div className="h-3 w-1/3 rounded-control bg-interactive" />
          <div className="h-3 w-full rounded-control bg-interactive" />
          <div className="h-3 w-5/6 rounded-control bg-interactive" />
        </div>
      </div>
      <div className="mt-8 space-y-2 animate-pulse motion-reduce:animate-none">
        <div className="h-9 rounded-panel bg-interactive/60" />
        <div className="h-9 rounded-panel bg-interactive/60" />
        <div className="h-9 rounded-panel bg-interactive/60" />
      </div>
    </div>
  );
}

/** FS113: "Part of Ocean's Collection · 2 of 3", linking to the collection. */
function HeroCollections({ collections }: { collections: unknown }) {
  const list = heroCollections(collections);
  if (!list.length) return null;
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-0.5">
      {list.map((collection) => (
        <span key={collection.id} className="inline-flex items-center gap-1">
          <UiIcon name="collections_bookmark" className="text-meta text-ink-3" />
          <span>{t("fs113.partOf")}</span>
          <Link to="/collections/$id" params={{ id: collection.id }} className="underline underline-offset-2 hover:text-ink">
            {collection.title}
          </Link>
          <span className="text-ink-3">{t("fs113.position", { position: collection.position, total: collection.total })}</span>
        </span>
      ))}
    </span>
  );
}

/** FS030: when the files first arrived, and the app a migrated library came from. */
function HeroProvenance({ files }: { files: readonly MediaFile[] }) {
  const { addedAt, donor } = titleProvenance(files);
  if (!addedAt) return null;
  return (
    <span className="basis-full text-meta text-ink-3">
      {donor
        ? t("detail.addedFrom", { date: formatDate(addedAt), app: donor })
        : t("detail.added", { date: formatDate(addedAt) })}
    </span>
  );
}

/**
 * One sentence that answers "can I watch it, and if not, why and when?" next to the state chip.
 * Built only from data the page already has; nothing is guessed.
 */
function MovieStateLine({ m, fileTimes }: { m: MovieAggregate; fileTimes: readonly (string | null | undefined)[] }) {
  const mode = useObserveMode();
  const sentence = movieStatusSentence({
    fileTimes,
    monitored: m.monitored,
    available: m.availability?.available,
    availableFrom: m.availability?.availableFrom,
    observing: mode.isSuccess && mode.data.observe,
  });
  return <span className="text-ui text-ink-2">{sentence}</span>;
}

export function MovieDetailPage() {
  const session = useSession();
  const { id } = useParams({ from: "/movie/$id" });
  const qc = useQueryClient();
  const movie = useQuery({
    queryKey: ["movie", id],
    queryFn: () => api<MovieAggregate>(`/movies/${id}`),
  });
  const transfers = useTitleTransfers(`movie:${id}`).data?.downloads ?? [];
  // what is on its way says more than "missing": then the transfer line is the one state shown
  const underWay = activeTransfer(transfers) !== null || stuckTransfer(transfers) !== null;
  if (movie.isPending) return <DetailSkeleton known={knownListRow(qc, "movies", id)} />;
  if (movie.isError && !movie.data) {
    if (isApiNotFoundError(movie.error))
      return <RemovedTitleNotice kind="movie" id={id} back={{ to: "/movies", label: t("nav.movies") }} />;
    return (
      <div className="p-8">
        <QueryErrorState error={movie.error} onRetry={() => void movie.refetch()} />
      </div>
    );
  }
  const m = movie.data;
  const summary = localizedOverview(readUiLocale(), m.overview, m.overviewNl);
  const files = m.editions.flatMap((e) => e.files.filter((f) => !f.missing_since));
  const totalSizeBytes = files.reduce((sum, f) => sum + (f.size_bytes ?? 0), 0);

  return (
    <div className="mx-auto px-5 pb-16 md:px-6 2xl:px-4">
      {movie.isError ? (
        <QueryErrorState error={movie.error} onRetry={() => void movie.refetch()} />
      ) : null}
      <Breadcrumb items={[{ label: t("nav.movies"), href: "/movies" }, { label: m.title }]} />
      <DetailHero
        title={
          <>
            {m.title} {m.year ? <span className="font-normal text-ink-3">({m.year})</span> : null}
          </>
        }
        path={
          <HeroPath
            resourceRef={`movie:${m.identityId}`}
            complete={files.length > 0}
            monitored={m.monitored}
            held={readHeldAcquisitions(m.heldAcquisitions).length > 0}
          />
        }
        posterUrl={m.posterUrl}
        backdropUrl={m.backdropUrl}
        overview={summary.text}
        overviewNote={summary.englishFallback ? t("detail.overviewEnglish") : null}
        meta={
          <>
            <TitleFacts facts={m.facts} genreLibrary="/movies" />
            {heroFileSummary(m.editions.length, files.length, totalSizeBytes, formatBytes) && (
              <span>{heroFileSummary(m.editions.length, files.length, totalSizeBytes, formatBytes)}</span>
            )}
            <LetterboxdDiaryFacts value={m.letterboxdDiary} />
            <HeroProvenance files={files} />
            <HeroCollections collections={m.collections} />
          </>
        }
        state={
          <>
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {files.length === 0 && underWay ? null : files.length > 0 ? (
              <StateChip tone="success">{t("library.state.available")}</StateChip>
            ) : m.monitored && m.availability?.available === false ? (
              <StateChip tone="neutral">{t("detailPage.notAvailableYet")}</StateChip>
            ) : m.monitored ? (
              <StateChip tone="wanted">{t("library.state.wanted")}</StateChip>
            ) : (
              <StateChip tone="neutral">{t("library.state.unmonitored")}</StateChip>
            )}
            {(files.length > 0 || !underWay) && <MovieStateLine m={m} fileTimes={files.map((file) => file.discovered_at)} />}
            <WatchChip watch={watchBadge(m)} lastPlayedAt={m.lastPlayedAt} />
          </span>
            <HeroTransfer resourceRef={`movie:${m.identityId}`} />
            {files.length > 0 ? <HeroCutoff movieId={m.identityId} /> : <HeroReleaseDates availability={m.availability} />}
          </>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <MovieFollowSwitch movieId={m.identityId} monitored={m.monitored} />
            <MediaSearchActions quiet={underWay || files.length > 0} resourceRef={`movie:${m.identityId}`} label={m.title} />
            <RememberObserveAction action={{ kind: "search-item", resourceRef: `movie:${m.identityId}` }} />
            <RememberObserveAction action={{ kind: "movie-monitor", id: m.identityId, monitored: !m.monitored }} />
            <MovieFileAssignments movieId={m.identityId} movieTitle={m.title} />
            <ActionMenu accessibleLabel={t("ux.moreActions")}>
              <ActionMenuSection label={t("mav.menu.edit")}>
                <EditLibraryMetadata domain="movie" itemId={m.identityId} itemTitle={m.title} />
                <VideoSearchTitlesAction target={{ kind: "movie", id: m.identityId }} />
                <ArtworkSelectionAction
                  domain="movie"
                  identityId={m.identityId}
                  title={m.title}
                  detailReady={movie.isSuccess && !movie.isFetching}
                />
                <EditLibraryTags domain="movie" itemId={m.identityId} itemTitle={m.title} />
                <RelatedMediaLinkAction resourceRef={`movie:${m.identityId}`} count={m.relationCount} />
              </ActionMenuSection>
              <ActionMenuSection label={t("mav.menu.files")}>
                <PreviewRename resourceRef={`movie:${m.identityId}`} title={m.title} />
                <MoveRootFolder resourceRef={`movie:${m.identityId}`} domain="movie" title={m.title} />
                <TitleRefreshButton kind="movie" identityId={m.identityId} pageKey={["movie", id]} />
              </ActionMenuSection>
              <ActionMenuSection label={t("mav.menu.danger")} danger>
                <LibraryDeletion kind="movie" identityId={m.identityId} title={m.title} invalidateKey={["movie", id]} />
              </ActionMenuSection>
            </ActionMenu>
          </div>
        }
      />

      {/* ST041: "waits another 47 min for a better release", with Grab now */}
      <HeldGrabs holds={readHeldAcquisitions(m.heldAcquisitions)} onChanged={() => movie.refetch()} />

      <section className="mt-6">
        <SectionLabel as="h2">{t("detail.files.title")}</SectionLabel>
        {/* FS035: several editions read as tabs with their own files and followed state */}
        <EditionFileTabs editions={m.editions} expectedRuntimeMinutes={m.facts?.runtimeMinutes} readReady={movie.isSuccess && movie.fetchStatus === "idle" && session.isSuccess && session.fetchStatus === "idle"} />
      </section>

      {/* FS034: featurettes and trailers in the movie folder, apart from the feature */}
      <LocalMovieExtras movieId={m.identityId} />
      <RelatedMedia resourceRef={`movie:${m.identityId}`} count={m.relationCount} />

      {/* AU-E01: version setting, language evidence, upgrade protection and availability, read on demand */}
      <DetailVersionSection>
        <HeroLanguageEvidence kind="movie" id={m.identityId} assignment={m.representationProfileId} settingsAction={<EditRepresentationSetup domain="movie" itemId={m.identityId} itemTitle={m.title} />} />
        <RepresentationsPanel movieId={m.identityId} files={m.editions.flatMap((edition) => edition.files)} />
        <MovieAvailabilityControl movieId={m.identityId} availability={m.availability ?? null} />
        <VideoUpgradeProtection kind="movie" id={m.identityId} />
        <UpgradeStopExplanation kind="movie" id={m.identityId} />
      </DetailVersionSection>

      <DisclosureSection
        title={t("ux.detail.historySection")}
        hint={t("ux.detail.historySectionHint")}
      >
        <VideoUpgradeHistory kind="movie" id={m.identityId} />
        <MediaHistory resourceRef={`movie:${m.identityId}`} />
        {m.arrHistory && <ArrHistoryPanel kind="movie" id={m.identityId} formatDateTime={formatDateTime} />}
      </DisclosureSection>

      <DisclosureSection
        title={t("ux.detail.diagnosticsSection")}
        hint={t("ux.detail.diagnosticsSectionHint")}
      >
        <WhyPanel resourceRef={`movie:${m.identityId}`} />
        <AcquisitionEvidence resourceRef={`movie:${m.identityId}`} />
        <MediaServerTitleEvidence kind="movie" id={m.identityId} />
        {/* FS031: does the file still follow the naming scheme? Read only when opened */}
        <RenameDriftSection resourceRef={`movie:${m.identityId}`} {...{ title: m.title }} />
        <AdminTitleInsights kind="movie" id={m.identityId} />
        <ShadowTitleDecisions resourceRef={`movie:${m.identityId}`} />
      </DisclosureSection>
    </div>
  );
}

export function SeriesDetailPage() {
  const session = useSession();
  const mode = useObserveMode();
  const mutationsDisabled =
    session.data?.user.role !== "admin" || !mode.isSuccess || mode.data.observe;
  const [openEpisode, setOpenEpisode] = useState<string | null>(null);
  const { id } = useParams({ from: "/series/$id" });
  const series = useQuery({
    queryKey: ["series", id],
    queryFn: () => api<SeriesAggregate>(`/series/${id}`),
  });
  const [openSeason, setOpenSeason] = useState<number | null>(null);
  const qc = useQueryClient();
  const invalidate = () => void invalidateVideoMonitoring(qc, "series", id);
  const seriesMonitor = useMutation({
    mutationFn: (monitored: boolean) =>
      api(`/series/${id}`, { method: "PATCH", body: JSON.stringify({ monitored }) }),
    onSuccess: invalidate,
  });
  const seasonMonitor = useMutation({
    mutationFn: (input: { season: number; monitored: boolean }) =>
      api(`/series/${id}/seasons/${input.season}`, {
        method: "PATCH",
        body: JSON.stringify({ monitored: input.monitored }),
      }),
    onSuccess: (_result, input) => {
      // MA103: say that it saved, with what changed
      announce(
        monitorAnnouncement(
          input.monitored,
          t("announce.season", { title: series.data?.title ?? "", season: input.season }),
          MONITOR_WORDS()
        )
      );
      return invalidate();
    },
  });
  const episodeMonitor = useMutation({
    mutationFn: (input: { episodeId: string; monitored: boolean }) =>
      api(`/series/${id}/episodes/${input.episodeId}`, {
        method: "PATCH",
        body: JSON.stringify({ monitored: input.monitored }),
      }),
    onSuccess: (_result, input) => {
      const season = series.data?.seasons.find((s) => s.episodes.some((e) => e.identityId === input.episodeId));
      const episode = season?.episodes.find((e) => e.identityId === input.episodeId);
      announce(
        monitorAnnouncement(
          input.monitored,
          season && episode
            ? t("announce.episode", { title: series.data?.title ?? "", season: season.seasonNumber, episode: episode.episodeNumber })
            : series.data?.title ?? "",
          MONITOR_WORDS()
        )
      );
      return invalidate();
    },
  });
  if (series.isPending) return <DetailSkeleton />;
  if (series.isError) {
    if (isApiNotFoundError(series.error))
      return <p className="p-8 text-danger">{t("detail.notFound")}</p>;
    return (
      <div className="p-8">
        <QueryErrorState error={series.error} onRetry={() => void series.refetch()} />
      </div>
    );
  }
  const s = series.data;

  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 md:px-8">
      <Breadcrumb items={[{ label: t("nav.series"), href: "/series" }, { label: s.title }]} />
      <DetailHero
        title={
          <>
            {s.title} {s.year ? <span className="font-normal text-ink-3">({s.year})</span> : null}
          </>
        }
        posterUrl={s.posterUrl}
        backdropUrl={s.backdropUrl}
        overview={s.overview}
        meta={
          <>
          <TitleFacts facts={s.facts} />
          <span className="text-xs text-ink-3">
            {s.seasons.length} {t("detail.seasons")} ·{" "}
            {s.seasons.reduce((n, season) => n + season.episodes.length, 0)} {t("detail.episodes")}
          </span>
          </>
        }
      />
      <div className="mt-3">
        <button
          type="button"
          role="switch"
          aria-checked={s.monitored}
          disabled={mutationsDisabled || seriesMonitor.isPending}
          onClick={() => seriesMonitor.mutate(!s.monitored)}
          className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-meta outline-none focus-visible:ring-2 focus-visible:ring-accent ${s.monitored ? "border-state-wanted text-state-wanted" : "border-rule text-ink-3"}`}
        >
          {/* VI117: a bookmark that turns into a checked bookmark when the series is followed */}
          <UiIcon name={s.monitored ? "bookmark_added" : "bookmark"} className="text-ui" />
          <span>{s.monitored ? t("detail.seriesMonitored") : t("detail.seriesUnmonitored")}</span>
        </button>
      </div>

      {[seriesMonitor.error, seasonMonitor.error, episodeMonitor.error]
        .filter(Boolean)
        .map((error, index) => (
          <p key={index} role="alert" className="mt-3 text-sm text-danger">
            {error?.message}
          </p>
        ))}
      {s.seasons.map((season) => {
        const have = season.episodes.filter((e) => e.files.some((f) => !f.missing_since)).length;
        const open = openSeason === season.seasonNumber;
        return (
          <section key={season.seasonNumber} className="mt-6">
            <div className="flex items-center gap-3">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpenSeason(open ? null : season.seasonNumber)}
                className="min-w-0 flex-1 rounded-panel text-left outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <SectionLabel trailing={`${have}/${season.episodes.length}`}>
                  {t("detail.season")} {String(season.seasonNumber).padStart(2, "0")}
                </SectionLabel>
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={season.monitored}
                aria-label={t("detail.monitorSeason", { season: season.seasonNumber })}
                disabled={mutationsDisabled || seasonMonitor.isPending}
                onClick={() =>
                  seasonMonitor.mutate({
                    season: season.seasonNumber,
                    monitored: !season.monitored,
                  })
                }
                className={`mb-3 shrink-0 rounded-full border px-2.5 py-0.5 text-label uppercase tracking-label outline-none focus-visible:ring-2 focus-visible:ring-accent ${season.monitored ? "border-state-wanted text-state-wanted" : "border-rule text-ink-3"}`}
              >
                {season.monitored ? t("library.state.monitored") : t("library.state.unmonitored")}
              </button>
            </div>
            {open && (
              <>
                <MediaSearchActions
                  resourceRef={`season:${s.identityId}:${season.seasonNumber}`}
                  label={t("detailPage.seasonPacks", { title: s.title, seasonNumber: season.seasonNumber })}
                />
                <p className="mt-2 text-xs text-ink-3">{t("detailPage.seasonSearchLooksForSeason")}</p>
              </>
            )}
            {open &&
              season.episodes.map((e) => (
                <Fragment key={e.identityId}>
                  <LedgerRow
                    id={`E${String(e.episodeNumber).padStart(2, "0")}`}
                    state={
                      e.files.some((f) => !f.missing_since) ? (
                        <StateChip tone="success">{t("library.state.available")}</StateChip>
                      ) : e.airDate && Date.parse(e.airDate) > Date.now() ? (
                        <StateChip tone="info">{t("detailPage.upcoming")}</StateChip>
                      ) : e.monitored ? (
                        <StateChip tone="wanted">{t("library.state.wanted")}</StateChip>
                      ) : (
                        <StateChip tone="neutral">{t("library.state.unmonitored")}</StateChip>
                      )
                    }
                    metrics={
                      <span className="flex items-center gap-2">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={e.monitored}
                          aria-label={t("detail.monitorEpisode", { episode: e.episodeNumber })}
                          disabled={mutationsDisabled || episodeMonitor.isPending}
                          onClick={() =>
                            episodeMonitor.mutate({
                              episodeId: e.identityId,
                              monitored: !e.monitored,
                            })
                          }
                          className={`rounded-full border px-2 py-0.5 text-label uppercase tracking-label outline-none focus-visible:ring-2 focus-visible:ring-accent ${e.monitored ? "border-state-wanted text-state-wanted" : "border-rule text-ink-3"}`}
                        >
                          {e.monitored
                            ? t("detail.monitored.short")
                            : t("detail.unmonitored.short")}
                        </button>
                      </span>
                    }
                  >
                    <button
                      type="button"
                      aria-expanded={openEpisode === e.identityId}
                      aria-controls={`episode-details-${e.identityId}`}
                      onClick={() =>
                        setOpenEpisode(openEpisode === e.identityId ? null : e.identityId)
                      }
                      className="text-left text-ui font-medium text-accent underline-offset-4 hover:underline focus-visible:outline-2"
                    >
                      {e.absoluteNumber != null && (
                        <span className="mr-2 text-meta text-ink-3">
                          #{e.absoluteNumber}
                        </span>
                      )}
                      {e.title ?? "—"}
                    </button>
                    {e.airDate && <p className="text-meta text-ink-3">{e.airDate}</p>}
                  </LedgerRow>
                  {openEpisode === e.identityId && (
                    <section
                      id={`episode-details-${e.identityId}`}
                      aria-label={t("detailPage.episodeDetails", { episodeNumber: e.episodeNumber })}
                      className="space-y-4 border-b border-rule py-5"
                    >
                      <h3 className="text-lg font-semibold">
                        {e.title ?? t("detailPage.episode", { episodeNumber: e.episodeNumber })}
                      </h3>
                      <p className="text-sm text-ink-3">{t("detailPage.seasonEpisode", { seasonNumber: season.seasonNumber, episodeNumber: e.episodeNumber, value: e.airDate ? t("residual.air_date_value0_352d23", { value0: e.airDate }) : t("residual.air_date_unknown_5edb54") })}
                      </p>
                      <MediaSearchActions
                        resourceRef={`episode:${e.identityId}`}
                        label={`${s.title} S${season.seasonNumber}E${e.episodeNumber}`}
                      />
                      <MediaFileDetails files={e.files} />
                      <AcquisitionEvidence resourceRef={`episode:${e.identityId}`} />
                    </section>
                  )}
                </Fragment>
              ))}
          </section>
        );
      })}
    </div>
  );
}
