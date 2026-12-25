import { RememberObserveAction } from "../components/ObserveIntents.js";
import { VideoUpgradeProtection } from "../components/VideoUpgradeProtection.js";
import { UpgradeStopExplanation } from "../components/UpgradeStopExplanation.js";
import { SeasonQualityMix } from "../components/SeasonQualityMix.js";
import { VideoUpgradeHistory } from "../components/VideoUpgradeHistory.js";
import { MediaServerTitleEvidence } from "../components/MediaServerTitleEvidence.js";
import { AdminTitleInsights } from "../components/TitleInsights.js";
import { SeriesMonitoringSummary } from "../components/SeriesMonitoringSummary.js";
import { NetworkLogo } from "../components/NetworkLogo.js";
import { SeriesEpisodeOrder } from "../components/SeriesEpisodeOrder.js";
import { EffectiveEpisodeOrder } from "../components/SeriesOrderEvidence.js";
import { HeroLanguageEvidence } from "../components/HeroLanguageEvidence.js";
import { DetailVersionSection } from "../components/DetailVersionSection.js";
import { VideoSearchTitlesAction } from "../components/VideoSearchTitlesAction.js";
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { qualityLabel } from "../lib/quality-label.js";
import { UiIcon } from "../components/UiIcon.js";
import { todayLocal } from "../lib/calendar.js";
import { knownListRow, type KnownRow } from "../lib/known-row.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { TitleFacts, type TitleFactsData } from "../components/TitleFacts.js";
import { ArtworkSelectionAction } from "../components/ArtworkSelectionAction.js";
import { useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { MediaSearchActions } from "../components/MediaSearchActions.js";
import { EpisodeReplacement } from "../components/EpisodeReplacement.js";
import { ManageEpisodes } from "../components/ManageEpisodes.js";
import { EditRepresentationSetup } from "../components/EditRepresentationSetup.js";
import { EditLibraryMetadata } from "../components/EditLibraryMetadata.js";
import { EditLibraryTags } from "../components/EditLibraryTags.js";
import { EditSeriesOptions } from "../components/EditSeriesOptions.js";
import { PreviewRename } from "../components/PreviewRename.js";
import { RenameDriftSection } from "../components/RenameDriftSection.js";
import { HeldGrabs } from "../components/HeldGrabs.js";
import { HeroPath } from "../components/HeroPath.js";
import { readHeldAcquisitions } from "../lib/held-grabs.js";
import { SeasonMissingSearch } from "../components/SeasonMissingSearch.js";
import { EpisodeSummary } from "../components/EpisodeSummary.js";
import { MoveRootFolder } from "../components/MoveRootFolder.js";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { TitleRefreshButton } from "../components/TitleRefreshButton.js";
import { SeriesMonitoringReapply } from "../components/SeriesMonitoringReapply.js";
import { WhyPanel } from "../components/WhyPanel.js";
import { MediaFileDetails, type MediaFile } from "../components/MediaFileDetails.js";
import { MediaHistory } from "../components/MediaHistory.js";
import { ArrHistoryPanel } from "../components/ArrHistoryImport.js";
import { SeriesSearchPanel } from "../components/SeriesSearchPanel.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  DisclosureSection,
  QueryErrorState,
  SectionLabel,
  StateChip,
  ActionMenu,
  IconStateChip,
  WatchChip,
  ActionMenuSection,
} from "../components/ui/index.js";
import { watchBadge, type WatchState } from "../lib/watch-state.js";
import { api, isApiNotFoundError } from "../lib/api.js";
import { invalidateVideoMonitoring } from "../lib/video-monitoring-cache.js";
import { RemovedTitleNotice } from "../components/RemovedTitleNotice.js";
import { ShadowTitleDecisions } from "../components/ShadowTitleDecisions.js";
import { formatBytes, formatDateTime, formatDate } from "../lib/format.js";
import { seriesDesiredState } from "../lib/series-desired-state.js";
import { t } from "../i18n/messages.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { sortBySize } from "../lib/size-sort.js";
import { RelatedMedia, RelatedMediaLinkAction } from "../components/RelatedMedia.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { transferLabel } from "../lib/active-transfer.js";
import { localizedOverview } from "../lib/localized-overview.js";
import {
  defaultOpenSeasons,
  EPISODE_FILTERS,
  episodeMatches,
  lastAiredEpisodeId,
  orderForSeriesType,
  seasonMissingTargets,
  seasonPeriod,
  toggleSeason,
  type EpisodeFilter,
} from "../lib/series-season-focus.js";
import { seriesHeroLine } from "../lib/series-hero.js";
import { multiEpisodeSpans } from "../lib/series-multi-episode.js";
import { placeSpecials } from "../lib/series-specials.js";
import { adjacentSeason, swipeDirection } from "../lib/season-swipe.js";
import { summarizeFileLanguages } from "../lib/file-languages.js";
import { toast } from "../components/ToastHost.js";
import { episodeRange } from "../lib/episode-range.js";
import { MilestoneMark } from "../components/MilestoneMark.js";
import { Tooltip } from "../components/ui/Tooltip.js";
import {
  averageEpisodeBytes,
  episodeCode,
  newlyCompleteSeasons,
  realEpisodeTitle,
  seasonMilestones,
  suggestStopFollowing,
} from "../lib/series-episode-marks.js";

interface SeriesAggregate {
  identityId: string;
  representationProfileId: string | null;
  title: string;
  year: number | null;
  monitored: boolean;
  desiredEpisodeCount: number;
  completeEpisodeCount: number;
  missingEpisodeCount: number;
  /** FE001: absent when no enabled media server reported any episode */
  watchState?: WatchState;
  /** VI035: the media server's latest play of any episode, when it reports one */
  lastPlayedAt?: string;
  watchedEpisodeCount?: number;
  ended?: boolean;
  posterUrl: string | null;
  backdropUrl: string | null;
  overview: string | null;
  /** FS104: network and provider status are optional for older servers. */
  facts?: TitleFactsData & { providerStatus?: string | null; network?: string | null; networkLogoUrl?: string | null };
  /** FS096: standard, daily or anime; absent on older servers. */
  seriesType?: string | null;
  /** FS022 — optional for older servers. */
  overviewNl?: string | null;
  /** FS024 — how many related-media links the title has (optional for older servers) */
  relationCount?: number;
  /** ST122: copied Radarr/Sonarr history exists for this title */
  arrHistory?: boolean;
  /** ST041: episode/season grabs waiting for their delay window (absent on older servers) */
  heldAcquisitions?: unknown;
  sizeBytes?: number | null;
  seasons: {
    seasonNumber: number;
    monitored: boolean;
    sizeBytes?: number | null;
    episodes: {
      identityId: string;
      episodeNumber: number;
      absoluteNumber?: number | null;
      selectedOrder?: unknown;
      title: string | null;
      airDate: string | null;
      monitored: boolean;
      desiredState?: { monitored: boolean; desired: boolean; missing: boolean; hasFile: boolean };
      /** Newest grab still on its way for this episode or its season pack (FS090). */
      activeTransfer?: { status: string; progress: number | null } | null;
      files: MediaFile[];
      sizeBytes?: number | null;
      /** FE001: a media server reported this episode's current file played */
      played?: boolean;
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
  durationMs: number;
  startedAt: string;
}

interface Decision {
  id: string;
  winnerTitle: string | null;
  decidedAt: string;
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

function AcquisitionEvidence({ resourceRef }: { resourceRef: string }) {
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
      api<{ decisions: Decision[] }>(`/decisions?resourceRef=${encodeURIComponent(resourceRef)}`),
  });
  const [openDecision, setOpenDecision] = useState<string | null>(null);
  return (
    <div className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
      <section>
        <SectionLabel>{t("seriesDetailPage.searchAttempts")}</SectionLabel>
        {attempts.isPending ? (
          <p className="py-2 text-xs text-ink-3">{t("common.loading")}</p>
        ) : attempts.isError ? (
          <QueryErrorState error={attempts.error} onRetry={() => void attempts.refetch()} />
        ) : attempts.data.attempts.length === 0 ? (
          <p className="py-2 text-xs text-ink-3">{t("seriesDetailPage.noSearchAttemptsRecorded")}</p>
        ) : (
          attempts.data.attempts.slice(0, 8).map((attempt) => (
            <div key={attempt.id} className="border-b border-rule py-2 last:border-b-0">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-meta text-ink-2">
                  {formatDateTime(attempt.startedAt)}
                </span>
                <span className="text-meta text-ink-3">
                  {t("seriesDetailPage.sentResultsMs", { trigger: attempt.trigger, dispatched: attempt.dispatched, results: attempt.results, durationMs: attempt.durationMs })}</span>
              </div>
              <ul className="mt-1 space-y-0.5">
                {attempt.plan.map((plan) => (
                  <li key={plan.indexerName} className="text-meta text-ink-2">
                    <span className="font-medium">{plan.indexerName}</span>{" "}
                    {plan.skipped ? (
                      <span className="text-meta text-warning">
                        · {plan.skipped.reason}
                      </span>
                    ) : (
                      <span className="text-meta text-ink-3">
                        · {plan.queries.map((query) => query.strategy).join(" → ")}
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
        <SectionLabel>{t("seriesDetailPage.releaseDecisions")}</SectionLabel>
        {decisions.isPending ? (
          <p className="py-2 text-xs text-ink-3">{t("common.loading")}</p>
        ) : decisions.isError ? (
          <QueryErrorState error={decisions.error} onRetry={() => void decisions.refetch()} />
        ) : decisions.data.decisions.length === 0 ? (
          <p className="py-2 text-xs text-ink-3">{t("seriesDetailPage.noReleaseDecisionsRecorded")}</p>
        ) : (
          decisions.data.decisions.slice(0, 8).map((decision) => (
            <div key={decision.id} className="border-b border-rule py-2 last:border-b-0">
              <button
                type="button"
                className="flex w-full items-baseline justify-between gap-2 text-left"
                aria-expanded={openDecision === decision.id}
                onClick={() => setOpenDecision(openDecision === decision.id ? null : decision.id)}
              >
                <span className="min-w-0 truncate text-meta font-medium">
                  {decision.winnerTitle ?? t("seriesDetailPage.noReleaseAccepted")}
                </span>
                <span className="shrink-0 text-meta text-ink-3">
                  {t("seriesDetailPage.candidates", { length: decision.candidates.length, formatDateTime: formatDateTime(decision.decidedAt) })}
                </span>
              </button>
              {openDecision === decision.id && (
                <ul className="mt-1.5 space-y-1.5">
                  {decision.candidates.map((candidate, index) => (
                    <li
                      key={`${candidate.title}:${index}`}
                      className="border-l-2 border-rule pl-2 text-meta"
                    >
                      <p className="truncate font-medium">{candidate.title}</p>
                      <p className="text-meta text-ink-3">
                        {t("seriesDetailPage.cfSeeders", { quality: candidate.quality, formatScore: candidate.formatScore, seeders: candidate.seeders ?? "?", value: candidate.sizeBytes ? ` · ${formatBytes(candidate.sizeBytes)}` : "" })}
                      </p>
                      {candidate.accepted ? (
                        <StateChip tone="success">{t("seriesDetailPage.accepted")}</StateChip>
                      ) : candidate.pending ? (
                        <StateChip tone="info">{t("seriesDetailPage.pending")}</StateChip>
                      ) : (
                        candidate.rejections.slice(0, 3).map((reason) => (
                          <p key={reason} className="text-meta text-danger">
                            ✕ {reason}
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
      </section>
    </div>
  );
}

function DetailSkeleton({ known }: { known?: KnownRow | null }) {
  return (
    <div className="mx-auto px-4 pb-12 md:px-5" aria-busy="true" aria-label={t("common.loading")}>
      <div className="mt-6 flex animate-pulse gap-5 motion-reduce:animate-none">
        {known?.posterUrl ? (
          <img src={known.posterUrl} alt="" decoding="async" className="aspect-[2/3] w-36 shrink-0 rounded-panel bg-interactive object-cover" />
        ) : (
          <div className="aspect-[2/3] w-36 rounded-panel bg-interactive" />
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
            <div className="h-7 w-2/3 rounded-control bg-interactive" />
          )}
          <div className="h-3 w-1/3 rounded-control bg-interactive" />
          <div className="h-3 w-full rounded-control bg-interactive" />
          <div className="h-3 w-5/6 rounded-control bg-interactive" />
        </div>
      </div>
    </div>
  );
}

function diskSize(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sizeLabel(value: unknown): string {
  const bytes = diskSize(value);
  return bytes === null ? t("seriesDetailPage.unknown") : formatBytes(bytes);
}

function episodeState(episode: SeriesAggregate["seasons"][number]["episodes"][number]) {
  const state = episodeDemandState(episode);
  if (!episode.played) return state;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {state}
      <WatchChip watch={watchBadge({ watchState: "watched" })} />
    </span>
  );
}

function episodeDemandState(episode: SeriesAggregate["seasons"][number]["episodes"][number]) {
  if (episode.activeTransfer && !episode.desiredState?.hasFile)
    return <StateChip tone="downloading">{transferLabel(episode.activeTransfer)}</StateChip>;
  if (episode.desiredState?.missing && episode.desiredState.desired)
    return <StateChip tone="warning">{t("seriesDetailPage.missing")}</StateChip>;
  if (episode.desiredState?.hasFile) return <StateChip tone="success">{t("seriesDetailPage.currentFile")}</StateChip>;
  if (episode.airDate && Date.parse(episode.airDate) > Date.now())
    return <StateChip tone="info">{t("seriesDetailPage.upcoming")}</StateChip>;
  if (episode.desiredState?.monitored) return <StateChip tone="neutral">{t("seriesDetailPage.noAiredDemand")}</StateChip>;
  return <StateChip tone="neutral">{t("seriesDetailPage.unmonitored")}</StateChip>;
}

/**
 * "gisteren", "over 3 dagen" for the week around today, a short date otherwise: a long column of
 * ISO dates reads slowly.
 */
function airDateLabel(iso: string): string {
  const day = iso.slice(0, 10);
  const days = Math.round((Date.parse(day) - Date.parse(todayLocal())) / 86_400_000);
  if (Number.isFinite(days) && Math.abs(days) <= 6)
    return new Intl.RelativeTimeFormat(intlLocale(readUiLocale()), { numeric: "auto" }).format(days, "day");
  return formatDate(day);
}

function isUpcoming(airDate: string | null): boolean {
  if (!airDate) return false;
  const at = Date.parse(airDate);
  return Number.isFinite(at) && at > Date.now();
}

/** FS098: an upcoming episode with a broadcast time shows day and time in the viewer's timezone. */
function upcomingAirLabel(airDate: string, upcoming: boolean): string {
  if (upcoming && airDate.length > 10 && Number.isFinite(Date.parse(airDate))) return formatDateTime(airDate);
  return airDateLabel(airDate);
}

// Match the existing Tailwind md boundary; hidden variants must not mount a second episode tree.
const DESKTOP_EPISODES_QUERY = "(min-width: 768px)";
function subscribeEpisodeLayout(notify: () => void) {
  const query = window.matchMedia(DESKTOP_EPISODES_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}
function desktopEpisodeLayout() {
  return window.matchMedia(DESKTOP_EPISODES_QUERY).matches;
}

export function SeriesDetailPage() {
  const desktopEpisodes = useSyncExternalStore(subscribeEpisodeLayout, desktopEpisodeLayout, () => false);
  const session = useSession();
  const mode = useObserveMode();
  const observing = mode.isSuccess && mode.data.observe;
  const mutationsDisabled =
    session.data?.user.role !== "admin" || !mode.isSuccess || mode.data.observe;
  const { id } = useParams({ from: "/series/$id" });
  const [seasonSizeOrder, setSeasonSizeOrder] = useSizeSort(
    "mediarr.series-detail.season-size-sort"
  );
  const [episodeSizeOrder, setEpisodeSizeOrder] = useSizeSort(
    "mediarr.series-detail.episode-size-sort"
  );
  const series = useQuery({
    queryKey: ["series", id],
    queryFn: () => api<SeriesAggregate>(`/series/${id}`),
  });
  // null until the operator toggles a season: the page then opens the newest season with gaps
  const [chosenSeasons, setChosenSeasons] = useState<Set<number> | null>(null);
  const [openEpisode, setOpenEpisode] = useState<string | null>(null);
  // FS100: "Link to another episode" opens the file assignments on that episode's file
  const [fileRequest, setFileRequest] = useState<{ fileId: string; nonce: number } | null>(null);
  const linkFile = (fileId: string) => setFileRequest({ fileId, nonce: Date.now() });
  // the season whose latest aired episode should scroll into view once it renders
  const scrollTarget = useRef<number | null>(null);
  const defaultSeasons = series.data ? defaultOpenSeasons(series.data.seasons) : [];
  const openSeasons = chosenSeasons ?? new Set(defaultSeasons);
  // AU-B06: opening a series used to scroll straight to the last aired episode, so the page opened
  // halfway down without its title, summary or actions. The default season still opens; the page
  // only scrolls when someone opens a season themselves.
  useEffect(() => {
    const season = scrollTarget.current;
    if (season === null) return;
    scrollTarget.current = null;
    const row = Array.from(
      document.querySelectorAll<HTMLElement>(
        `[data-season-number="${season}"] [data-last-aired="true"]`
      )
    ).find((element) => element.getClientRects().length > 0);
    row?.scrollIntoView({ block: "center", behavior: "smooth" });
  });
  const flipSeason = (seasonNumber: number): void => {
    if (!openSeasons.has(seasonNumber)) scrollTarget.current = seasonNumber;
    setChosenSeasons(toggleSeason(openSeasons, seasonNumber));
  };
  // FS110: on the phone a season picker and a sideways swipe show one season at a time
  const seasonFocus = useRef<number | null>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const focusSeason = (seasonNumber: number): void => {
    seasonFocus.current = seasonNumber;
    setChosenSeasons(new Set([seasonNumber]));
  };
  useEffect(() => {
    const season = seasonFocus.current;
    if (season === null) return;
    seasonFocus.current = null;
    document.querySelector<HTMLElement>(`[data-season-number="${season}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  });
  const swipeSeasons = (seasonNumber: number, endX: number, endY: number, order: readonly number[]): void => {
    const start = touchStart.current;
    touchStart.current = null;
    if (!start) return;
    const direction = swipeDirection(endX - start.x, endY - start.y);
    const target = direction ? adjacentSeason(order, seasonNumber, direction) : null;
    if (target !== null) focusSeason(target);
  };
  const qc = useQueryClient();
  // FS084/VI039: a season that turns complete while the page is open is marked once
  const seasonCompletion = useRef<{ id: string; seasons: Map<number, boolean> } | null>(null);
  const [justCompleted, setJustCompleted] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    const data = series.data;
    if (!data) return;
    const previous = seasonCompletion.current?.id === id ? seasonCompletion.current.seasons : null;
    const { next, completed } = newlyCompleteSeasons(previous, data.seasons);
    seasonCompletion.current = { id, seasons: next };
    if (completed.length === 0) return;
    for (const seasonNumber of completed)
      toast({ title: t("seriesDetailPage.seasonComplete", { season: seasonNumber }), detail: data.title });
    setJustCompleted(new Set(completed));
    const timer = window.setTimeout(() => setJustCompleted(new Set()), 6000);
    return () => window.clearTimeout(timer);
  }, [series.data, id]);
  const invalidate = () => void invalidateVideoMonitoring(qc, "series", id);
  const seriesMonitor = useMutation({
    mutationFn: (monitored: boolean) =>
      api(`/series/${id}`, { method: "PATCH", body: JSON.stringify({ monitored }) }),
    onSuccess: invalidate,
  });
  const seasonMonitor = useMutation({
    mutationFn: (input: { season: number; monitored: boolean; episodes: number; undo?: boolean }) =>
      api(`/series/${id}/seasons/${input.season}`, {
        method: "PATCH",
        body: JSON.stringify({ monitored: input.monitored }),
      }),
    onSuccess: (_data, input) => {
      invalidate();
      // FS083: a season switch says how many episodes it touched and can be taken back at once
      if (input.undo) return;
      toast({
        title: t(input.monitored ? "seriesDetailPage.seasonFollowed" : "seriesDetailPage.seasonUnfollowed", {
          season: input.season,
          count: input.episodes,
        }),
        tone: "info",
        action: {
          label: t("seriesDetailPage.undo"),
          run: () => seasonMonitor.mutate({ ...input, monitored: !input.monitored, undo: true }),
        },
      });
    },
  });
  // FS094: each open season can narrow its episodes to missing, present or upcoming
  const [episodeFilters, setEpisodeFilters] = useState<Record<number, EpisodeFilter>>({});
  const episodeMonitor = useMutation({
    mutationFn: (input: { episodeId: string; monitored: boolean }) =>
      api(`/series/${id}/episodes/${input.episodeId}`, {
        method: "PATCH",
        body: JSON.stringify({ monitored: input.monitored }),
      }),
    onSuccess: invalidate,
  });
  // FS089: shift-click sets the run since the last clicked box in one batch request
  const episodeRangeMonitor = useMutation({
    mutationFn: (input: { ids: string[]; monitored: boolean }) =>
      api(`/series/${id}/episodes/bulk`, {
        method: "POST",
        body: JSON.stringify({ ids: input.ids, action: input.monitored ? "monitor" : "unmonitor" }),
      }),
    onSuccess: invalidate,
  });
  const rangeAnchor = useRef<string | null>(null);
  const toggleEpisodeMonitor = (
    orderedIds: readonly string[],
    episode: { identityId: string; monitored: boolean },
    shift: boolean
  ): void => {
    const range = shift ? episodeRange(orderedIds, rangeAnchor.current, episode.identityId) : null;
    rangeAnchor.current = episode.identityId;
    if (range && range.length <= 500) {
      episodeRangeMonitor.mutate({ ids: range, monitored: !episode.monitored });
      return;
    }
    episodeMonitor.mutate({ episodeId: episode.identityId, monitored: !episode.monitored });
  };

  if (series.isPending) return <DetailSkeleton known={knownListRow(qc, "series", id)} />;
  if (series.isError && !series.data) {
    if (isApiNotFoundError(series.error))
      return <RemovedTitleNotice kind="series" id={id} back={{ to: "/series", label: t("nav.series") }} />;
    return (
      <div className="p-8">
        <h1 className="mb-4 text-xl font-semibold">{t("seriesDetailPage.series")}</h1>
        <QueryErrorState error={series.error} onRetry={() => void series.refetch()} />
      </div>
    );
  }
  const s = series.data;
  const orderReadReady = series.isSuccess && series.fetchStatus === "idle" && session.isSuccess && session.fetchStatus === "idle";
  const desiredState = seriesDesiredState(s);
  const summary = localizedOverview(readUiLocale(), s.overview, s.overviewNl);

  return (
    <div className="mx-auto px-5 pb-12 md:px-6 2xl:px-4">
      {series.isError ? (
        <QueryErrorState error={series.error} onRetry={() => void series.refetch()} />
      ) : null}
      <Breadcrumb items={[{ label: t("nav.series"), href: "/series" }, { label: s.title }]} />
      <DetailHero
        title={
          <>
            {s.title} {s.year ? <span className="font-normal text-ink-3">({s.year})</span> : null}
            <NetworkLogo url={s.facts?.networkLogoUrl} />
          </>
        }
        path={
          <HeroPath
            resourceRef={`series:${s.identityId}`}
            complete={s.completeEpisodeCount > 0 && s.missingEpisodeCount === 0}
            monitored={s.monitored && s.missingEpisodeCount > 0}
            held={readHeldAcquisitions(s.heldAcquisitions).length > 0}
          />
        }
        posterUrl={s.posterUrl}
        backdropUrl={s.backdropUrl}
        overview={summary.text}
        overviewNote={summary.englishFallback ? t("detail.overviewEnglish") : null}
        meta={
          <>
          <TitleFacts facts={s.facts} perEpisode genreLibrary="/series" />
          {seriesHeroLine(s.facts, s.ended) && (
            <span className="text-ui text-ink-2">{seriesHeroLine(s.facts, s.ended)}</span>
          )}
          <span className="text-xs text-ink-3">
            {t("seriesDetailPage.seasonsAiredEpisodesCompleteTotal", { length: s.seasons.length, completeEpisodeCount: s.completeEpisodeCount, desiredEpisodeCount: s.desiredEpisodeCount, sizeLabel: sizeLabel(s.sizeBytes) })}
          </span>
          </>
        }
        state={
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <IconStateChip tone={desiredState.tone} label={desiredState.label} icon={desiredState.icon} />
            <WatchChip
              watch={watchBadge({
                watchState: s.watchState,
                watchedEpisodeCount: s.watchedEpisodeCount,
                episodeFileCount: s.seasons
                  .flatMap((season) => season.episodes)
                  .filter((episode) => episode.files.some((file) => !file.missing_since)).length,
              })}
              lastPlayedAt={s.lastPlayedAt}
            />
            <span className="text-ui text-ink-2">
              {!s.monitored
                ? t("detail.stateLine.unmonitored")
                : s.missingEpisodeCount > 0
                  ? t(observing ? "detail.stateLine.episodesMissingObserve" : "detail.stateLine.episodesMissing", { count: s.missingEpisodeCount })
                  : s.desiredEpisodeCount > 0
                    ? t("detail.stateLine.episodesComplete", { count: s.completeEpisodeCount })
                    : t("detail.stateLine.noEpisodesYet")}
            </span>
            {suggestStopFollowing(s) && (
              <span className="basis-full text-meta text-ink-3">{t("seriesDetailPage.stopFollowingHint")}</span>
            )}
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={s.monitored}
              disabled={mutationsDisabled || seriesMonitor.isPending}
              onClick={() => seriesMonitor.mutate(!s.monitored)}
              className="inline-flex min-h-11 items-center gap-2 rounded-control border border-rule px-3 py-1.5 text-meta text-ink-2 hover:bg-interactive md:min-h-8"
            >
              {/* AU-E07: a switch names what it controls; its state shows as the track, not as a warning colour */}
              <span aria-hidden="true" className={`relative inline-block h-4 w-7 rounded-full transition-colors ${s.monitored ? "bg-accent" : "bg-rule-strong"}`}>
                <span className={`absolute top-0.5 size-3 rounded-full bg-on-accent transition-[left] motion-reduce:transition-none ${s.monitored ? "left-3.5" : "left-0.5"}`} />
              </span>
              {t("seriesDetailPage.followSwitch")}
            </button>
            <RememberObserveAction action={{ kind: "series-monitor", id: s.identityId, monitored: !s.monitored }} />
            <RememberObserveAction action={{ kind: "search-item", resourceRef: `series:${s.identityId}` }} />
            <ManageEpisodes
              seriesId={s.identityId}
              seriesTitle={s.title}
              episodes={s.seasons.flatMap((season) =>
                season.episodes.map((episode) => ({
                  ...episode,
                  seasonNumber: season.seasonNumber,
                }))
              )}
              mutationsDisabled={mutationsDisabled}
              onChanged={invalidate}
              fileRequest={fileRequest}
            />
            <ActionMenu accessibleLabel={t("ux.moreActions")}>
              <ActionMenuSection label={t("mav.menu.edit")}>
                <EditLibraryMetadata domain="series" itemId={s.identityId} itemTitle={s.title} />
                <VideoSearchTitlesAction target={{ kind: "series", id: s.identityId }} />
                <ArtworkSelectionAction
                  domain="series"
                  identityId={s.identityId}
                  title={s.title}
                  detailReady={series.isSuccess && !series.isFetching}
                />
                <EditLibraryTags domain="series" itemId={s.identityId} itemTitle={s.title} />
                <RelatedMediaLinkAction resourceRef={`series:${s.identityId}`} count={s.relationCount} />
              </ActionMenuSection>
              <ActionMenuSection label={t("mav.menu.files")}>
                <PreviewRename resourceRef={`series:${s.identityId}`} title={s.title} />
                <MoveRootFolder
                  resourceRef={`series:${s.identityId}`}
                  domain="series"
                  title={s.title}
                />
                <SeriesMonitoringReapply seriesId={s.identityId} disabled={mutationsDisabled} />
                <TitleRefreshButton kind="series" identityId={s.identityId} pageKey={["series", id]} />
              </ActionMenuSection>
              <ActionMenuSection label={t("mav.menu.danger")} danger>
                <LibraryDeletion kind="series" identityId={s.identityId} title={s.title} invalidateKey={["series", id]} />
              </ActionMenuSection>
            </ActionMenu>
          </div>
        }
      />

      <DisclosureSection title={t("videoClarity.monitorTitle")}>
        <SeriesMonitoringSummary id={s.identityId} monitored={s.monitored} editor={<EditSeriesOptions itemId={s.identityId} itemTitle={s.title} />} />
      </DisclosureSection>
      {/* AU-E01: version setting, language evidence and upgrade protection, read on demand */}
      <DetailVersionSection>
        <HeroLanguageEvidence kind="series" id={s.identityId} assignment={s.representationProfileId} settingsAction={<EditRepresentationSetup domain="series" itemId={s.identityId} itemTitle={s.title} />} />
        <VideoUpgradeProtection kind="series" id={s.identityId} />
        <UpgradeStopExplanation kind="series" id={s.identityId} />
      </DetailVersionSection>
      {/* ST041: episode/season grabs that wait for a better release, with Grab now */}
      <HeldGrabs holds={readHeldAcquisitions(s.heldAcquisitions)} onChanged={() => series.refetch()} />
      <WhyPanel resourceRef={`series:${s.identityId}`} />
      <RelatedMedia resourceRef={`series:${s.identityId}`} count={s.relationCount} />
      {[seriesMonitor.error, seasonMonitor.error, episodeMonitor.error, episodeRangeMonitor.error]
        .filter(Boolean)
        .map((error, index) => (
          <p key={index} role="alert" className="mt-3 text-sm text-danger">
            {error?.message}
          </p>
        ))}

      <SeriesSearchPanel key={s.identityId} seriesId={s.identityId} />

      <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2">
        <SizeSort
          label={t("seriesDetailPage.seasonSort")}
          defaultLabel={t("residual.season_number_60a393")}
          value={seasonSizeOrder}
          onChange={setSeasonSizeOrder}
        />
        <SizeSort
          label={t("seriesDetailPage.episodeSort")}
          defaultLabel={t("residual.episode_number_6b7714")}
          value={episodeSizeOrder}
          onChange={setEpisodeSizeOrder}
        />
        <p className="hidden self-end text-meta text-ink-3 md:block">{t("seriesDetailPage.shiftClickRange")}</p>
      </div>

      {/* FS110: phone season picker; swipe sideways on the episodes to move between seasons */}
      {s.seasons.length > 1 && (
        <nav aria-label={t("seasonSwipe.picker")} className="chip-row-scroll mt-4 flex gap-1 overflow-x-auto md:hidden">
          {s.seasons.map((season) => (
            <Button
              key={season.seasonNumber}
              variant={openSeasons.size === 1 && openSeasons.has(season.seasonNumber) ? "primary" : "ghost"}
              aria-pressed={openSeasons.size === 1 && openSeasons.has(season.seasonNumber)}
              className="shrink-0 px-3 text-meta"
              onClick={() => focusSeason(season.seasonNumber)}
            >
              {season.seasonNumber === 0 ? t("seasonSwipe.specials") : t("seasonSwipe.season", { season: season.seasonNumber })}
            </Button>
          ))}
        </nav>
      )}
      {s.seasons.length > 1 && <p className="mt-1 text-meta text-ink-3 md:hidden">{t("seasonSwipe.hint")}</p>}
      <div className="mt-4 space-y-3">
        {s.seasons.length === 0 && <p className="py-4 text-sm text-ink-2">{t("seriesDetailPage.noSeasonsRecorded")}</p>}
        {sortBySize(
          s.seasons,
          seasonSizeOrder,
          (season) => diskSize(season.sizeBytes),
          (season) => String(season.seasonNumber).padStart(10, "0")
        ).map((season) => {
          const episodeFilter = episodeFilters[season.seasonNumber] ?? "all";
          const anime = s.seriesType === "anime";
          const period = seasonPeriod(season.episodes);
          const episodes = sortBySize(
            orderForSeriesType(season.episodes, s.seriesType).filter((episode) => episodeMatches(episode, episodeFilter)),
            episodeSizeOrder,
            (episode) => diskSize(episode.sizeBytes),
            (episode) => episode.identityId
          );
          const present = season.episodes.filter((episode) =>
            episode.files.some((file) => !file.missing_since)
          ).length;
          const open = openSeasons.has(season.seasonNumber);
          const lastAired = lastAiredEpisodeId(season.episodes);
          // FS097: one file covering S01E01-E02 is shown as one linked set
          const multiSpans = multiEpisodeSpans(season.episodes);
          // FS095: season-0 specials shown where they aired, marked as special
          const seasonSpecials = season.seasonNumber > 0 ? (placeSpecials(s.seasons).get(season.seasonNumber) ?? []) : [];
          const milestones = seasonMilestones(
            season.seasonNumber,
            season.episodes,
            Boolean(s.ended) || s.seasons.some((other) => other.seasonNumber > season.seasonNumber)
          );
          const averageBytes = averageEpisodeBytes(diskSize(season.sizeBytes), present);
          const celebrating = justCompleted.has(season.seasonNumber);
          return (
            <section
              key={season.seasonNumber}
              data-season-number={season.seasonNumber}
              className="overflow-clip rounded-panel border border-rule bg-raised/30"
            >
              {/* MA120: an open season keeps its header (counts, fold toggle) at the top while its episodes scroll.
                  The stuck header is opaque: episode rows scrolling beneath it must never tint its ink-3 text. */}
              <div className={`flex flex-wrap items-center gap-2 px-3 py-2.5 ${open ? "sticky top-[var(--app-header-height,3.5rem)] z-10 border-b border-rule bg-shell" : "bg-shell/40 hover:bg-interactive/30"}`}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => flipSeason(season.seasonNumber)}
                  className="flex min-w-40 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1 rounded-control text-left outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <span className="text-body font-semibold">{t("seriesDetailPage.season", { seasonNumber: season.seasonNumber })}</span>
                  <span className="text-meta text-ink-3">
                    {t("seriesDetailPage.withCurrentFilesTotalSize", { present, length: season.episodes.length, sizeLabel: sizeLabel(season.sizeBytes) })}
                  </span>
                  <SeasonQualityMix episodes={season.episodes} />
                  {averageBytes !== null && (
                    <span className="text-meta text-ink-3">
                      {t("seriesDetailPage.averageEpisodeSize", { size: formatBytes(averageBytes) })}
                    </span>
                  )}
                  {celebrating && (
                    <span role="status" className="inline-flex items-center gap-1 rounded-control bg-success/15 px-1.5 py-0.5 text-meta font-medium text-success">
                      <UiIcon name="check_circle" className="text-meta" />
                      {t("seriesDetailPage.complete")}
                    </span>
                  )}
                  {(period.from !== null || period.next) && (
                    <span className="text-meta text-ink-3">
                      {period.from !== null && (period.from === period.to ? String(period.from) : `${period.from}–${period.to}`)}
                      {period.from !== null && period.next ? " · " : ""}
                      {period.next ? t("seriesDetailPage.nextAiring", { date: airDateLabel(period.next) }) : ""}
                    </span>
                  )}
                  <span
                    aria-hidden="true"
                    className="ml-auto rounded-control border border-rule bg-canvas px-1.5 py-0.5 text-meta text-ink-3"
                  >
                    {open ? "−" : "+"}
                  </span>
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
                      episodes: season.episodes.length,
                    })
                  }
                  className={`min-h-11 rounded-control border px-2 py-1 text-label uppercase tracking-label md:min-h-8 ${season.monitored ? "border-state-wanted bg-canvas text-state-wanted" : "border-rule bg-canvas text-ink-3 hover:text-ink"}`}
                >
                  {season.monitored ? t("seriesDetailPage.monitored") : t("seriesDetailPage.unmonitored")}
                </button>
                {/* FS079: the season buttons search one full-season release; say so in words */}
                <Tooltip content={t("seriesDetailPage.fullSeasonSearchHint")}>
                  <span className="text-meta text-ink-3">{t("seriesDetailPage.fullSeasonSearch")}</span>
                </Tooltip>
                <MediaSearchActions
                  compact
                  resourceRef={`season:${s.identityId}:${season.seasonNumber}`}
                  label={t("seriesDetailPage.seasonPacks", { title: s.title, seasonNumber: season.seasonNumber })}
                />
                {/* FS078: only the missing followed episodes, one search each, beside the season pack */}
                <SeasonMissingSearch
                  seriesId={s.identityId}
                  source={series.data}
                  seasonNumber={season.seasonNumber}
                  episodes={seasonMissingTargets(season.episodes)}
                  disabled={mutationsDisabled || series.isFetching || !series.isSuccess}
                />
              </div>

              {open && (
                <>
                  <div role="group" aria-label={t("seriesDetailPage.episodeFilter")} className="flex flex-wrap gap-1 border-t border-rule px-3 py-2">
                    {EPISODE_FILTERS.map((filter) => (
                      <Button
                        key={filter}
                        variant={episodeFilter === filter ? "primary" : "ghost"}
                        aria-pressed={episodeFilter === filter}
                        className="px-2 text-meta"
                        onClick={() => setEpisodeFilters((current) => ({ ...current, [season.seasonNumber]: filter }))}
                      >
                        {t(`seriesDetailPage.episodeFilter.${filter}`)}
                        {filter !== "all" && (
                          <span className={episodeFilter === filter ? "" : "text-ink-3"}>
                            {season.episodes.filter((episode) => episodeMatches(episode, filter)).length}
                          </span>
                        )}
                      </Button>
                    ))}
                  </div>
                  {episodes.length === 0 && (
                    <p className="border-t border-rule px-3 py-3 text-meta text-ink-3">{t("seriesDetailPage.episodeFilterEmpty")}</p>
                  )}
                  {seasonSpecials.length > 0 && (
                    <div className="border-t border-rule px-3 py-2">
                      <p className="text-meta font-medium text-ink-2">{t("seriesSpecials.heading")}</p>
                      <ul className="mt-1 space-y-1 text-meta text-ink-2">
                        {seasonSpecials.map(({ special, afterEpisodeNumber }) => (
                          <li key={special.identityId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <StateChip tone="info">{t("seriesSpecials.chip")}</StateChip>
                            <span className="tabular-nums text-ink-3">{episodeCode(0, special.episodeNumber)}</span>
                            <span className="font-medium text-ink">{realEpisodeTitle(special.title) ?? t("seriesDetailPage.untitledEpisode")}</span>
                            <span className="text-ink-3">
                              {afterEpisodeNumber === null
                                ? t("seriesSpecials.beforeFirst")
                                : t("seriesSpecials.after", { episode: episodeCode(season.seasonNumber, afterEpisodeNumber) })}
                              {special.airDate ? ` · ${airDateLabel(special.airDate)}` : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {desktopEpisodes && (
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label={t("seriesDetailPage.seasonEpisodes", { seasonNumber: season.seasonNumber })}
                    className="hidden overflow-x-auto border-t border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent md:block"
                  >
                    <table className="w-full min-w-[980px] border-collapse text-meta">
                      <thead>
                        <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                          <th className="w-12 px-2 py-1.5 text-left font-medium">
                            <UiIcon name="visibility" className="text-meta" />
                            <span className="sr-only">{t("seriesDetailPage.monitored")}</span>
                          </th>
                          <th className="w-16 px-2 py-1.5 text-left font-medium">{t("seriesDetailPage.ep")}</th>
                          <th className="px-2 py-1.5 text-left font-medium">{t("seriesDetailPage.title")}</th>
                          <th className="w-32 px-2 py-1.5 text-left font-medium">{t("seriesDetailPage.airDate")}</th>
                          <th className="w-36 px-2 py-1.5 text-left font-medium">{t("seriesDetailPage.quality")}</th>
                          <th className="w-24 px-2 py-1.5 text-left font-medium">{t("seriesDetailPage.subtitlesColumn")}</th>
                          <th className="w-24 px-2 py-1.5 text-right font-medium">{t("seriesDetailPage.totalSize")}</th>
                          <th className="w-28 px-2 py-1.5 text-left font-medium">{t("seriesDetailPage.status")}</th>
                          <th className="w-56 px-2 py-1.5 text-right font-medium">{t("seriesDetailPage.actions")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {episodes.map((episode) => {
                          const currentFile = episode.files.find((file) => !file.missing_since);
                          const expanded = openEpisode === episode.identityId;
                          const upcoming = isUpcoming(episode.airDate);
                          const subtitleLanguages = summarizeFileLanguages(episode.files).subtitles;
                          return (
                            <Fragment key={episode.identityId}>
                              <tr
                                data-episode-id={episode.identityId}
                                data-last-aired={episode.identityId === lastAired || undefined}
                                className={`border-b border-rule align-middle hover:bg-interactive/30 ${episode.identityId === lastAired ? "bg-accent-muted/20" : ""}`}
                              >
                                <td className="px-2 py-1.5">
                                  <input
                                    type="checkbox"
                                    checked={episode.monitored}
                                    disabled={mutationsDisabled || episodeMonitor.isPending || episodeRangeMonitor.isPending}
                                    onChange={(event) =>
                                      toggleEpisodeMonitor(
                                        episodes.map((item) => item.identityId),
                                        episode,
                                        (event.nativeEvent as MouseEvent).shiftKey === true
                                      )
                                    }
                                    aria-label={t("detail.monitorEpisode", {
                                      episode: episode.episodeNumber,
                                    })}
                                    className="h-4 w-4 accent-[var(--color-accent)]"
                                  />
                                </td>
                                <td className="px-2 py-1.5 text-meta tabular-nums text-ink-2">
                                  {anime && episode.absoluteNumber != null ? (
                                    // FS096: anime reads by absolute number; season and episode stay small
                                    <>
                                      <span className="block text-ui font-semibold text-ink">{episode.absoluteNumber}</span>
                                      <span className="block text-ink-3">{episodeCode(season.seasonNumber, episode.episodeNumber)}</span>
                                    </>
                                  ) : (
                                    <>
                                      {episode.episodeNumber}
                                      {episode.absoluteNumber != null ? (
                                        <span className="ml-1 text-ink-3">
                                          #{episode.absoluteNumber}
                                        </span>
                                      ) : null}
                                    </>
                                  )}
                                  {orderReadReady && <EffectiveEpisodeOrder value={episode.selectedOrder} />}
                                </td>
                                <td className="min-w-0 px-2 py-1.5">
                                  <button
                                    type="button"
                                    aria-expanded={expanded}
                                    onClick={() =>
                                      setOpenEpisode(expanded ? null : episode.identityId)
                                    }
                                    className={`max-w-full truncate text-left font-medium hover:text-accent ${upcoming || !realEpisodeTitle(episode.title) ? "text-ink-3" : "text-ink"}`}
                                  >
                                    {realEpisodeTitle(episode.title) ?? t("seriesDetailPage.untitledEpisode")}
                                  </button>
                                  {milestones.has(episode.identityId) && (
                                    <span className="ml-2">
                                      <MilestoneMark milestone={milestones.get(episode.identityId)} />
                                    </span>
                                  )}
                                  {multiSpans.get(episode.identityId) && (
                                    <span className="mt-0.5 flex items-center gap-1 text-meta text-ink-3">
                                      <UiIcon name="link" className="text-meta" />
                                      {multiSpans.get(episode.identityId)!.text}
                                    </span>
                                  )}
                                </td>
                                <td className="px-2 py-1.5 text-meta text-ink-3">
                                  {episode.airDate ? upcomingAirLabel(episode.airDate, upcoming) : "—"}
                                  {upcoming && s.facts?.network ? (
                                    <span className="block">{s.facts.network}</span>
                                  ) : null}
                                  {episode.identityId === lastAired ? (
                                    <span className="mt-0.5 block text-meta font-medium text-accent">
                                      {t("seriesDetailPage.lastAired")}
                                    </span>
                                  ) : null}
                                </td>
                                <td className="px-2 py-1.5 text-meta text-ink-2">
                                  {qualityLabel(currentFile?.import_quality) ?? "—"}
                                </td>
                                <td className="px-2 py-1.5 text-meta text-ink-2">
                                  {currentFile ? (
                                    <span className="flex flex-wrap items-center gap-1">
                                      {subtitleLanguages.length > 0 ? <span>{subtitleLanguages.join(", ")}</span> : <span className="text-ink-3">{t("heroLanguage.rowNoEmbedded")}</span>}
                                    </span>
                                  ) : (
                                    "—"
                                  )}
                                </td>
                                <td className="px-2 py-1.5 text-right text-meta text-ink-2">
                                  {/* AU-E09: an episode without a file has no size; "0 byte" read as an empty file */}
                                  {currentFile ? sizeLabel(episode.sizeBytes) : "—"}
                                </td>
                                <td className="px-2 py-1.5">{episodeState(episode)}</td>
                                <td className="px-2 py-1 text-right">
                                  <div className="flex flex-wrap items-center justify-end gap-1">
                                    <MediaSearchActions
                                      compact
                                      resourceRef={`episode:${episode.identityId}`}
                                      label={`${s.title} S${season.seasonNumber}E${episode.episodeNumber}`}
                                    />
                                    {currentFile && (
                                      <EpisodeReplacement
                                        compact
                                        seriesId={s.identityId}
                                        episodeId={episode.identityId}
                                        label={`${s.title} S${season.seasonNumber}E${episode.episodeNumber}`}
                                      />
                                    )}
                                    <button
                                      type="button"
                                      aria-expanded={expanded}
                                      onClick={() =>
                                        setOpenEpisode(expanded ? null : episode.identityId)
                                      }
                                      className="min-h-8 rounded-control border border-rule px-2 text-meta text-ink-2 hover:border-accent hover:text-ink"
                                    >{t("seriesDetailPage.details")}</button>
                                  </div>
                                </td>
                              </tr>
                              {expanded && (
                                <tr className="border-b border-rule bg-deep/35">
                                  <td colSpan={9} className="px-4 py-4">
                                    <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(28rem,1.25fr)]">
                                      <div>
                                        <EpisodeSummary episodeId={episode.identityId} />
                                        <SectionLabel>{t("seriesDetailPage.files")}</SectionLabel>
                                        <MediaFileDetails files={episode.files} readReady={orderReadReady} />
                                        {currentFile?.id && (
                                          <Button variant="secondary" className="mt-2" onClick={() => linkFile(currentFile.id!)}>
                                            {t("seriesDetailPage.linkToOtherEpisode")}
                                          </Button>
                                        )}
                                      </div>
                                      <AcquisitionEvidence
                                        resourceRef={`episode:${episode.identityId}`}
                                      />
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  )}

                  {!desktopEpisodes && (
                  <div
                    className="divide-y divide-rule border-t border-rule md:hidden"
                    onTouchStart={(event) => {
                      const touch = event.touches[0];
                      touchStart.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
                    }}
                    onTouchEnd={(event) => {
                      const touch = event.changedTouches[0];
                      if (touch) swipeSeasons(season.seasonNumber, touch.clientX, touch.clientY, s.seasons.map((entry) => entry.seasonNumber));
                    }}
                  >
                    {episodes.map((episode) => {
                      const currentFile = episode.files.find((file) => !file.missing_since);
                      const expanded = openEpisode === episode.identityId;
                      return (
                        <div
                          key={episode.identityId}
                          data-episode-id={episode.identityId}
                          data-last-aired={episode.identityId === lastAired || undefined}
                          className={`px-2 py-2.5 ${episode.identityId === lastAired ? "bg-accent-muted/20" : ""}`}
                        >
                          <div className="flex items-start gap-2">
                            {/* FS108: a 44px tap target around the small box */}
                            <label className="-my-2.5 -ml-2.5 grid h-11 w-11 shrink-0 cursor-pointer place-items-center">
                            <input
                              type="checkbox"
                              checked={episode.monitored}
                              disabled={mutationsDisabled || episodeMonitor.isPending}
                              onChange={() =>
                                episodeMonitor.mutate({
                                  episodeId: episode.identityId,
                                  monitored: !episode.monitored,
                                })
                              }
                              aria-label={t("detail.monitorEpisode", {
                                episode: episode.episodeNumber,
                              })}
                              className="h-5 w-5 accent-[var(--color-accent)]"
                            />
                            </label>
                            <div className="min-w-0 flex-1">
                              <button
                                type="button"
                                aria-expanded={expanded}
                                onClick={() => setOpenEpisode(expanded ? null : episode.identityId)}
                                className="block max-w-full truncate text-left text-ui font-medium hover:text-accent"
                              >
                                <span className="tabular-nums">
                                  {anime && episode.absoluteNumber != null ? `${episode.absoluteNumber} · ` : `${episodeCode(season.seasonNumber, episode.episodeNumber)} · `}
                                </span>
                                {realEpisodeTitle(episode.title) ?? t("seriesDetailPage.untitledEpisode")}
                              </button>
                              {orderReadReady && <EffectiveEpisodeOrder value={episode.selectedOrder} />}
                              {milestones.has(episode.identityId) && (
                                <MilestoneMark milestone={milestones.get(episode.identityId)} />
                              )}
                              {multiSpans.get(episode.identityId) && (
                                <p className="mt-0.5 flex items-center gap-1 text-meta text-ink-3">
                                  <UiIcon name="link" className="text-meta" />
                                  {multiSpans.get(episode.identityId)!.text}
                                </p>
                              )}
                              <p className="mt-0.5 text-meta text-ink-3">
                                {episode.airDate ? upcomingAirLabel(episode.airDate, isUpcoming(episode.airDate)) : t("seriesDetailPage.airDateUnknown")}
                                {isUpcoming(episode.airDate) && s.facts?.network ? ` · ${s.facts.network}` : ""}
                                {episode.identityId === lastAired
                                  ? ` · ${t("seriesDetailPage.lastAired")}`
                                  : ""}
                                {currentFile?.import_quality
                                  ? ` · ${qualityLabel(currentFile.import_quality)}`
                                  : ""}
                                {t("seriesDetailPage.totalSize2", { sizeLabel: episode.files.some((file) => !file.missing_since) ? sizeLabel(episode.sizeBytes) : "—" })}
                              </p>
                            </div>
                            {episodeState(episode)}
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-1">
                            <MediaSearchActions
                              compact
                              resourceRef={`episode:${episode.identityId}`}
                              label={`${s.title} S${season.seasonNumber}E${episode.episodeNumber}`}
                            />
                            {currentFile && (
                              <EpisodeReplacement
                                compact
                                seriesId={s.identityId}
                                episodeId={episode.identityId}
                                label={`${s.title} S${season.seasonNumber}E${episode.episodeNumber}`}
                              />
                            )}
                            <button
                              type="button"
                              onClick={() => setOpenEpisode(expanded ? null : episode.identityId)}
                              className="min-h-11 rounded-control border border-rule px-2 text-meta text-ink-2"
                            >
                              {expanded ? t("seriesDetailPage.hideDetails") : t("seriesDetailPage.details")}
                            </button>
                          </div>
                          {expanded && (
                            <div className="mt-3 space-y-5 border-t border-rule pt-3">
                              <EpisodeSummary episodeId={episode.identityId} />
                              <MediaFileDetails files={episode.files} readReady={orderReadReady} />
                              {currentFile?.id && (
                                <Button variant="secondary" onClick={() => linkFile(currentFile.id!)}>
                                  {t("seriesDetailPage.linkToOtherEpisode")}
                                </Button>
                              )}
                              <AcquisitionEvidence resourceRef={`episode:${episode.identityId}`} />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  )}
                </>
              )}
            </section>
          );
        })}
      </div>
      <DisclosureSection
        title={t("ux.detail.historySection")}
        hint={t("ux.detail.historySectionHint")}
        className="mt-6"
      >
        <VideoUpgradeHistory kind="series" id={s.identityId} />
        <MediaHistory
          resourceRef={`series:${s.identityId}`}
          scopeNote={t("residual.series_history_currently_shows_activity_recorded_dir_18d912")}
        />
        {s.arrHistory && <ArrHistoryPanel kind="series" id={s.identityId} formatDateTime={formatDateTime} />}
      </DisclosureSection>

      <DisclosureSection
        title={t("ux.detail.diagnosticsSection")}
        hint={t("ux.detail.diagnosticsSectionHint")}
      >
        <SeriesEpisodeOrder seriesId={s.identityId} title={s.title} detailReady={orderReadReady} />
        {/* FS031: does the series still follow the naming scheme? Read only when opened */}
        <RenameDriftSection resourceRef={`series:${s.identityId}`} {...{ title: s.title }} />
        <MediaServerTitleEvidence kind="series" id={s.identityId} />
        <AdminTitleInsights kind="series" id={s.identityId} />
        <ShadowTitleDecisions resourceRef={`series:${s.identityId}`} />
      </DisclosureSection>
    </div>
  );
}
