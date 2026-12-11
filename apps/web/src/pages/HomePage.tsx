import { withReadableQueryData } from "../lib/cached-read.js";
import { AttentionIncidentActions } from "../components/AttentionIncidentActions.js";
import { LibraryQualityCard } from "../components/LibraryQualityCard.js";
import { entriesWithoutSource, needsCoverage, readCoverage } from "../lib/source-gaps.js";
import { accountMediaTypes, navAllowedForMediaTypes } from "../lib/account-media-types.js";
import { readAttentionPage } from "../lib/attention-inbox.js";
import type { DownloadRow as SharedDownloadRow } from "@mediarr/contracts/list-responses";
import { MilestoneMark } from "../components/MilestoneMark.js";
import { weekStrip, weekStripPoster } from "../lib/week-strip.js";
import { addDays, availableFrom, buildCalendarQuery, entriesInCalendarRange, formatDay, nextUpcoming, todayLocal, validateCalendarEntries, type CalendarResponse } from "../lib/calendar.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { statusLabel } from "../lib/status-catalog.js";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { readRecentPages } from "../lib/recent-pages.js";
import { FeaturedNewcomer } from "../components/FeaturedNewcomer.js";
import { LibraryMilestone } from "../components/LibraryMilestone.js";
import { syncAppBadge } from "../lib/app-badge.js";
import { hasActiveDownload, pollWhileActive } from "../lib/polling.js";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { HealthResponse } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import type { OnboardingStatus } from "./OnboardingPage.js";
import { formatClockTime, formatDateTime, formatRecent, formatRelative } from "../lib/format.js";
import { liveConnection } from "../lib/live-updates.js";
import {
  attentionSince,
  failingNotificationChannels,
  firstSentence,
  healthLinkSearch,
  nextSearchRound,
  addedDayLabels,
  splitStuckImports,
  type AddedDay,
} from "../lib/home-signals.js";
import { seriesDesiredState } from "../lib/series-desired-state.js";
import { t } from "../i18n/messages.js";
import { UiIcon } from "../components/UiIcon.js";
import { ActivityFeed } from "../components/ActivityFeed.js";
import { HomeStorageForecast } from "../components/HomeStorageForecast.js";
import { HomeStuckTasks } from "../components/HomeStuckTasks.js";
import { HomeTakeoverSuggestion } from "../components/HomeTakeoverSuggestion.js";
import { HomeShadowDifferences } from "../components/HomeShadowDifferences.js";
import { HomeActivityDigest } from "../components/HomeActivityDigest.js";
import { HomeSuggestions } from "../components/HomeInsights.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { showsShadowBlock } from "../lib/shadow-summary.js";
import { DASHBOARD_BLOCKS, hideBlock, moveBlock, phoneLayout, renderedDashboardBlocks, useDashboardLayout, usePhoneWidth, withPhoneLayout, type DashboardBlockId, type DashboardLayout } from "../lib/dashboard-layout.js";
import { DashboardCustomize } from "../components/DashboardCustomize.js";
import {
  ActionMenu,
  Button,
  DiagnosticBanner,
  DisclosureSection,
  QueryErrorState,
  EmptyState,
  ExactTime,
  LedgerRow,
  PageHeader,
  Panel,
  PosterCard,
  PosterGrid,
  PosterThumb,
  ReelMeter,
  SectionLabel,
  IconStateChip,
  StateChip,
  type StateTone,
} from "../components/ui/index.js";
import type { MovieListRow, SeriesListRow } from "../lib/response-types.js";

type DownloadRow = Pick<SharedDownloadRow, "id" | "title" | "status" | "progress" | "failureReason" | "grabbedAt" | "posterUrl"> & {
  resourceRef?: string | null;
  /** SN008: the title's own page, when the download belongs to one */
  resourceHref?: string | null;
};

/** SN008: only an in-app path opens from a download row (never an absolute or protocol URL). */
export function downloadTitleHref(row: { resourceHref?: string | null }): string | null {
  const href = row.resourceHref;
  return typeof href === "string" && href.startsWith("/") && !href.startsWith("//") ? href : null;
}
type MovieRow = MovieListRow;
interface SeriesRow extends SeriesListRow {
  desiredEpisodeCount: number;
  completeEpisodeCount: number;
  missingEpisodeCount: number;
}
const STATUS_TONE: Record<string, StateTone> = {
  sent: "info",
  downloading: "downloading",
  completed: "importing",
  imported: "success",
  failed: "blocked",
  abandoned: "neutral",
};

/** VI017: "Today", "Yesterday" or "This week" over the first poster of each day group. */
function AddedDayTag({ day }: { day: AddedDay | null }) {
  if (!day || day === "earlier") return null;
  return (
    <span aria-hidden="true" className="absolute left-2 top-2 z-10 rounded-control bg-canvas/90 px-1.5 py-0.5 text-label font-medium uppercase tracking-label text-ink shadow-e1">
      {t(`homePage.added.${day}`)}
    </span>
  );
}

/** VI019: the idle transfers card names the clock time of the next automatic search round. */
function idleTransfersCopy(nextSearchAt: string | null | undefined): string {
  const round = nextSearchRound(nextSearchAt);
  if (!round) return t("home.transfers.empty");
  if (round.kind === "soon") return t("homePage.transfersIdleRoundSoon");
  return t("homePage.transfersIdleRoundAt", { time: formatClockTime(round.at) });
}

function movieState(movie: MovieRow) {
  if (movie.hasFile) return <StateChip tone="success">{t("homePage.available")}</StateChip>;
  if (movie.monitored) return <StateChip tone="wanted">{t("homePage.wanted")}</StateChip>;
  return <StateChip tone="neutral">{t("homePage.unmonitored")}</StateChip>;
}

function seriesState(series: SeriesRow) {
  const state = seriesDesiredState(series);
  return <IconStateChip tone={state.tone} label={state.label} icon={state.icon} />;
}

async function readHomeCalendar(start: string, end: string, signal: AbortSignal) {
  const range = { start, end };
  const result = await api<CalendarResponse>(
    buildCalendarQuery({ monitored: "monitored" }, range),
    { signal }
  );
  validateCalendarEntries(result?.entries);
  return result;
}

/**
 * What is coming in the next seven days across every followed media type, grouped by day. Hidden
 * when nothing is coming or the calendar cannot be read; the Agenda holds the full picture.
 */
function ThisWeek() {
  const today = todayLocal();
  const weekRange = { start: today, end: addDays(today, 6) };
  const aheadRange = { start: addDays(today, 7), end: addDays(today, 120) };
  const week = useQuery({
    queryKey: ["home", "this-week", today],
    queryFn: ({ signal }) => readHomeCalendar(weekRange.start, weekRange.end, signal),
    staleTime: 5 * 60_000,
  });
  const entries = entriesInCalendarRange(week.data?.entries ?? [], weekRange);
  // SN013: an empty week looks further ahead, so the block names the next date instead of vanishing.
  const ahead = useQuery({
    queryKey: ["home", "next-upcoming", today],
    queryFn: ({ signal }) => readHomeCalendar(aheadRange.start, aheadRange.end, signal),
    enabled: week.isSuccess && entries.length === 0,
    staleTime: 30 * 60_000,
  });
  const next = ahead.isSuccess ? nextUpcoming(entriesInCalendarRange(ahead.data.entries, aheadRange), aheadRange.start) : null;
  // SN019: a release this week that no enabled indexer would search for
  const coverage = useQuery({
    queryKey: ["home", "indexer-coverage"],
    queryFn: async ({ signal }) => readCoverage(await api<unknown>("/indexers/domain-coverage", { signal })),
    enabled: week.isSuccess && needsCoverage(entries),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const gaps = entriesWithoutSource(entries, coverage.isSuccess ? coverage.data : null);
  const failedCalendar = week.isError ? week : ahead.isError && entries.length === 0 ? ahead : null;
  if (failedCalendar) return (
    <section className="mt-4" aria-label={t("homePage.thisWeek")}>
      <SectionLabel>{t("homePage.thisWeek")}</SectionLabel>
      <QueryErrorState error={failedCalendar.error} onRetry={() => void failedCalendar.refetch()} />
      <Link to="/calendar" className="mt-2 inline-block text-meta text-accent hover:underline">{t("homePage.openCalendar")}</Link>
    </section>
  );
  if (week.isSuccess && entries.length === 0 && next)
    return (
      <section className="mt-4" aria-label={t("homePage.thisWeek")}>
        <div className="flex items-center justify-between gap-3">
          <SectionLabel>{t("homePage.thisWeek")}</SectionLabel>
          <Link to="/calendar" className="text-meta text-accent hover:underline">{t("homePage.openCalendar")}</Link>
        </div>
        <p className="mt-2 rounded-panel bg-raised p-3 text-ui text-ink-2 shadow-e1">
          <span>{t("homePage.thisWeekNothing")}</span>{" "}
          <span>{t("homePage.thisWeekNext")}</span>{" "}
          {next.entry.route ? (
            <a href={next.entry.route} className="font-medium text-ink hover:text-accent">{next.entry.title}</a>
          ) : (
            <span className="font-medium text-ink">{next.entry.title}</span>
          )}
          {next.entry.detail && <span className="text-meta text-ink-3"> {next.entry.detail}</span>}{" "}
          <span>{t("homePage.thisWeekNextOn", { date: formatDay(next.day, { weekday: "long", day: "numeric", month: "long" }, intlLocale(readUiLocale())) })}</span>
        </p>
      </section>
    );
  if (!week.isSuccess || entries.length === 0) return null;
  // VI015: seven day columns from today, each with the small posters of what lands that day
  const days = weekStrip(entries, today);
  return (
    <section className="mt-4" aria-label={t("homePage.thisWeek")}>
      <div className="flex items-center justify-between gap-3">
        <SectionLabel>{t("homePage.thisWeek")}</SectionLabel>
        <Link to="/calendar" className="text-meta text-accent hover:underline">{t("homePage.openCalendar")}</Link>
      </div>
      {gaps.map((gap) => (
        <p key={gap.domain} className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-panel border border-warning/40 bg-warning/5 px-3 py-2 text-meta text-ink">
          <UiIcon name="search_off" className="text-warning" />
          <span>
            {t("sn019.noSource", {
              domain: t(`sn019.domain.${gap.domain}`),
              titles: gap.entries.slice(0, 3).map((entry) => entry.title).join(", ") + (gap.entries.length > 3 ? t("sn019.more", { count: gap.entries.length - 3 }) : ""),
            })}
          </span>
          <Link to="/indexers" className="font-medium text-accent hover:underline">{t("sn019.fix")}</Link>
        </p>
      ))}
      <ol className="mt-2 grid gap-2 sm:grid-cols-4 lg:grid-cols-7">
        {days.map(({ day, kind, items }) => (
          <li
            key={day}
            aria-current={kind === "today" ? "date" : undefined}
            className={`min-w-0 rounded-panel bg-raised p-2 shadow-e1 ${kind === "today" ? "ring-2 ring-inset ring-accent" : ""} ${items.length === 0 ? "max-sm:hidden" : ""}`}
          >
            <p className={`text-label uppercase tracking-label ${kind === "today" ? "font-semibold text-ink" : "text-ink-3"}`}>
              {kind === "today"
                ? t("homePage.dayToday")
                : kind === "tomorrow"
                  ? t("homePage.dayTomorrow")
                  : formatDay(day, { weekday: "short", day: "numeric" }, intlLocale(readUiLocale()))}
            </p>
            {items.length === 0 && <p className="mt-2 text-meta text-ink-3">{t("vi015.nothing")}</p>}
            <ul className="mt-2 grid gap-2">
              {items.slice(0, 5).map((entry) => (
                <li key={entry.id} className="flex min-w-0 items-start gap-2 text-ui">
                  <PosterThumb posterUrl={weekStripPoster(entry.posterUrl)} resourceRef={`${entry.domain === "episode" ? "series" : entry.domain}:${entry.parentId ?? entry.id}`} />
                  <span className="flex min-w-0 flex-1 flex-col">
                  {entry.route ? (
                    <a href={entry.route} className="truncate text-ink hover:text-accent">{entry.title}</a>
                  ) : (
                    <span className="truncate text-ink">{entry.title}</span>
                  )}
                  {entry.detail && <span className="truncate text-meta text-ink-3">{entry.detail}</span>}
                  {/* SN014: a real air time is shown in your own clock ("from 03:00") */}
                  {availableFrom(entry) && (
                    <span className="truncate text-meta text-ink-3">{t("homePage.availableFrom", { time: formatClockTime(availableFrom(entry)!.getTime()) })}</span>
                  )}
                  <MilestoneMark milestone={entry.milestone} />
                  </span>
                </li>
              ))}
              {items.length > 5 && (
                <li className="text-meta text-ink-3">{t("homePage.thisWeekMore", { count: items.length - 5 })}</li>
              )}
            </ul>
          </li>
        ))}
      </ol>
    </section>
  );
}


export function HomePage() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return <p role="status">{t("common.loading")}</p>;
  return <HomeContent key={JSON.stringify([...scope, session.data?.user.role])} scope={scope} />;
}

/** SN011: the five title pages you opened last, kept per account in this browser. */
function RecentPages() {
  const session = useSession();
  const userId = session.data?.user.id ?? null;
  const [pages] = useState(() => (userId ? readRecentPages(userId) : []));
  if (pages.length === 0) return null;
  return (
    <nav aria-label={t("homePage.recentPages")} className="mt-3 max-sm:order-3">
      <p className="text-label uppercase tracking-label text-ink-3">{t("homePage.recentPages")}</p>
      <ul className="chip-row-scroll mt-1.5 flex gap-2 overflow-x-auto pb-1">
        {pages.map((page) => (
          <li key={page.path} className="shrink-0">
            <Link
              to={page.path}
              className="inline-flex min-h-11 max-w-[16rem] items-center gap-1.5 rounded-control border border-rule bg-raised px-2.5 text-meta text-ink-2 hover:border-accent hover:text-ink md:min-h-8"
            >
              <UiIcon name="history" className="text-meta text-ink-3" />
              <span className="truncate">{page.title}</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function HomeContent({ scope }: { scope: readonly [string, boolean] }) {
  const [savedLayout, saveLayout, layoutSync] = useDashboardLayout();
  // SN005: under 768 px Start follows its own order, edited separately from the desktop layout
  const phone = usePhoneWidth();
  const layout = phone ? phoneLayout(savedLayout) : savedLayout;
  const setLayout = (next: DashboardLayout) =>
    saveLayout(phone ? withPhoneLayout(savedLayout, next) : { ...next, ...(savedLayout.phone ? { phone: savedLayout.phone } : {}) });
  const qc = useQueryClient(), session = useSession(), role = session.data?.user.role;
  const attentionKey = ["home", "attention", ...scope, role];
  const currentAttention = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const healthRead = useQuery({
    queryKey: ["health"],
    queryFn: ({ signal }) => api<HealthResponse>("/system/health", { signal }),
    refetchInterval: 30_000,
  });
  const health = withReadableQueryData(healthRead);
  const downloadsRead = useQuery({
    queryKey: ["downloads", "home", ...scope],
    queryFn: ({ signal }) => api<{ downloads: DownloadRow[] }>("/downloads?state=history&limit=8", { signal }),
    refetchInterval: pollWhileActive(hasActiveDownload, 15_000),
  });
  const downloads = withReadableQueryData(downloadsRead);
  const activeDownloadsRead = useQuery({
    queryKey: ["downloads", "home", "active", ...scope],
    queryFn: ({ signal }) => api<{ downloads: DownloadRow[]; total: number; nextSearchAt?: string | null }>("/downloads?state=active&limit=8", { signal }),
    refetchInterval: pollWhileActive<{ downloads: DownloadRow[] }>(data => data.downloads.length > 0, 15_000),
  });
  const activeDownloads = withReadableQueryData(activeDownloadsRead);
  const recentMoviesRead = useQuery({
    queryKey: ["home", "recent-movies", ...scope],
    queryFn: ({ signal }) => api<{ movies: MovieRow[] }>("/movies?limit=8&sort=added&order=desc&summary=0", { signal }),
    staleTime: 30_000,
  });
  const recentMovies = withReadableQueryData(recentMoviesRead);
  const recentSeriesRead = useQuery({
    queryKey: ["home", "recent-series", ...scope],
    queryFn: ({ signal }) => api<{ series: SeriesRow[] }>("/series?limit=8&sort=added&order=desc&summary=0", { signal }),
    staleTime: 30_000,
  });
  const recentSeries = withReadableQueryData(recentSeriesRead);
  const mightNeedSetup = role === "admin" &&
    !recentMovies.isPending && !recentSeries.isPending &&
    !recentMovies.data?.movies?.length && !recentSeries.data?.series?.length;
  const onboarding = useQuery({
    queryKey: ["onboarding", scope[0], scope[1] ? "adult-onboarding" : "public", role],
    queryFn: ({ signal }) => api<OnboardingStatus>("/system/onboarding", { signal }),
    enabled: mightNeedSetup,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const attention = useQuery({
    queryKey: attentionKey, staleTime: 30_000, retry: false,
    queryFn: async ({ signal }) => {
      if (!currentAttention()) throw new Error(t("attentionFlow.invalidEvidence"));
      const page = readAttentionPage(await api<unknown>("/operations/attention?state=open&offset=0&limit=3&includeNotificationFailures=1", { signal }), "open", undefined, 0, 3, true);
      if (!currentAttention()) throw new Error(t("attentionFlow.invalidEvidence"));
      return page;
    }, refetchInterval: 30_000,
  });
  const attentionData = attention.isSuccess ? attention.data : undefined;
  const refreshAttention = async (id: string) => {
    if (!currentAttention()) return undefined;
    const result = await attention.refetch();
    return currentAttention() && result.isSuccess ? result.data.incidents.find(incident => incident.id === id) : undefined;
  };

  // VI087: the installed app carries the number of open problems on its icon
  const openProblems = attention.isSuccess ? attention.data.counts.open : null;
  useEffect(() => {
    if (openProblems !== null) syncAppBadge(openProblems);
  }, [openProblems]);
  const unhealthyChecks = health.data?.checks.filter((check) => check.status !== "healthy") ?? [];
  const active = activeDownloads.data?.downloads ?? [];
  const { stuck: stuckImports, moving: movingDownloads } = splitStuckImports(active);
  const recentTransfers = downloads.data?.downloads ?? [];
  // AU-C01/C02: the outcome list shows while loading, on error or with rows; health only while not all green
  const showTransfers = !downloads.isSuccess || recentTransfers.length > 0;
  const showHealth = !health.isSuccess || unhealthyChecks.length > 0;
  const openIncidents = attentionData?.incidents ?? [];
  const failingChannels = failingNotificationChannels(attentionData?.notificationFailures ?? []);
  const liveState = useSyncExternalStore(liveConnection.subscribe, liveConnection.getSnapshot, () => "idle" as const);
  // SN119: the Shadow differences block is for admins during Observe/Shadow only
  const observe = useObserveMode();
  const unavailableBlocks: DashboardBlockId[] = [
    ...(role === "admin" && showsShadowBlock(observe.known, observe.data?.takeoverMode) ? [] : ["shadowDiff" as const]),
    // library suggestions read admin-only insights
    ...(role === "admin" ? [] : ["suggestions" as const]),
    // SN097: an account without films or series does not get their Start blocks
    ...(navAllowedForMediaTypes("/movies", accountMediaTypes(session.data?.preferences?.mediaTypes)) ? [] : ["recentMovies" as const]),
    ...(navAllowedForMediaTypes("/series", accountMediaTypes(session.data?.preferences?.mediaTypes)) ? [] : ["recentSeries" as const]),
  ];

  const dashboardBlocks: Record<DashboardBlockId, ReactNode> = {
    ledger: (
      <section className="mt-3 rounded-panel border border-rule bg-raised p-3">
        <SectionLabel
          trailing={activeDownloads.isSuccess ? t("homePage.activeDownloads", { total: activeDownloads.data.total, shown: active.length }) : undefined}
        >{t("homePage.acquisitionLedger")}</SectionLabel>
        {activeDownloads.isError && activeDownloads.data !== undefined && <QueryErrorState error={activeDownloads.error} onRetry={() => void activeDownloads.refetch()} />}
        {activeDownloads.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : activeDownloads.data === undefined ? (
          <p role="alert" className="py-3 text-sm text-danger">{t("homePage.transferStateCouldNotBe")}
            <Button onClick={() => void activeDownloads.refetch()}>{t("homePage.retry")}</Button>
          </p>
        ) : active.length === 0 ? (
          <p className="py-3 text-ui text-ink-3">{idleTransfersCopy(activeDownloads.data.nextSearchAt)}</p>
        ) : (
          <>
          {stuckImports.length > 0 && (
            <div className="mb-3 rounded-panel border border-warning/40 bg-warning/5 px-3 py-2.5">
              <p className="text-label font-medium uppercase tracking-label text-warning">
                {t("homePage.stuckImports", { count: stuckImports.length })}
              </p>
              <ul className="mt-1.5 grid gap-1.5">
                {stuckImports.map((download) => (
                  <li key={download.id} className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block break-words text-ui font-medium">{download.title}</span>
                      <span className="block text-meta text-ink-2">
                        {download.failureReason ? firstSentence(download.failureReason) : t("homePage.stuckImportNeedsReview")}
                      </span>
                    </span>
                    <Link to="/workbench" className="shrink-0 text-meta text-accent hover:underline">
                      {t("homePage.openImportWorkbench")}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {movingDownloads.length > 0 && (
          <div className="overflow-hidden rounded-panel border border-rule">
            <div className="hidden grid-cols-[minmax(0,1fr)_12rem_8rem] gap-3 border-b border-rule bg-canvas px-3 py-2 text-label uppercase tracking-label text-ink-3 md:grid">
              <span>{t("homePage.titleAcquired")}</span>
              <span>{t("homePage.progress")}</span>
              <span>{t("homePage.status")}</span>
            </div>
            {movingDownloads.map((download) => (
              <div
                key={download.id}
                className="grid gap-3 border-b border-rule px-3 py-3.5 last:border-0 hover:bg-interactive/35 md:grid-cols-[minmax(0,1fr)_12rem_8rem] md:items-center"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <PosterThumb posterUrl={download.posterUrl} resourceRef={download.resourceRef} />
                  <div className="min-w-0">
                    {downloadTitleHref(download) ? (
                      <Link
                        to={downloadTitleHref(download)!}
                        className="block break-words text-ui font-medium hover:text-accent hover:underline"
                      >
                        {download.title}
                      </Link>
                    ) : (
                      <p className="break-words text-ui font-medium">{download.title}</p>
                    )}
                    <p className="mt-1 text-meta text-ink-3">
                      {formatDateTime(download.grabbedAt)}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  {download.progress != null && (
                    <ReelMeter value={download.progress} label={download.title} />
                  )}
                  <span className="text-meta">
                    {download.progress == null
                      ? t("homePage.unknown")
                      : `${Math.round(download.progress * 100)}%`}
                  </span>
                </div>
                <StateChip tone={STATUS_TONE[download.status] ?? "neutral"}>
                  {download.status}
                </StateChip>
              </div>
            ))}
          </div>
          )}
          </>
        )}
        <Link to="/downloads" className="mt-3 inline-block text-sm text-accent hover:underline">{t("nav.downloads")}</Link>
      </section>
    ),
    thisWeek: <ThisWeek />,
    recentMovies: (
      <section className="mt-4">
        <div className="flex items-center justify-between gap-3">
          <SectionLabel>{t("homePage.recentlyAddedMovies")}</SectionLabel>
          <Link to="/movies" className="text-meta text-accent hover:underline">{t("homePage.viewAllMovies")}</Link>
        </div>
        {recentMovies.isError && recentMovies.data !== undefined && <QueryErrorState error={recentMovies.error} onRetry={() => void recentMovies.refetch()} />}
        {recentMovies.isPending ? (
          <p className="py-5 text-ui text-ink-3">{t("homePage.loadingRecentMovies")}</p>
        ) : recentMovies.data === undefined ? (
          <QueryErrorState error={recentMovies.error} onRetry={() => void recentMovies.refetch()} />
        ) : recentMovies.data.movies.length === 0 ? (
          <EmptyState
            title={t("homePage.noMoviesYet")}
            description={t("homePage.addAMovieFromThe")}
          />
        ) : (
          <PosterGrid minCardWidth={170}>
            {recentMovies.data.movies.map((movie, index, all) => (
              <Link
                key={movie.id}
                to="/movie/$id"
                params={{ id: movie.id }}
                className="relative rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <AddedDayTag day={addedDayLabels(all, (row) => row.addedAt)[index] ?? null} />
                <PosterCard
                  title={movie.title}
                  subtitle={movie.year ? String(movie.year) : null}
                  posterUrl={movie.posterUrl}
                  state={movieState(movie)}
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      </section>
    ),
    recentSeries: (
      <section className="mt-4">
        <div className="flex items-center justify-between gap-3">
          <SectionLabel>{t("homePage.recentlyAddedSeries")}</SectionLabel>
          <Link to="/series" className="text-meta text-accent hover:underline">{t("homePage.viewAllSeries")}</Link>
        </div>
        {recentSeries.isError && recentSeries.data !== undefined && <QueryErrorState error={recentSeries.error} onRetry={() => void recentSeries.refetch()} />}
        {recentSeries.isPending ? (
          <p className="py-5 text-ui text-ink-3">{t("homePage.loadingRecentSeries")}</p>
        ) : recentSeries.data === undefined ? (
          <QueryErrorState error={recentSeries.error} onRetry={() => void recentSeries.refetch()} />
        ) : recentSeries.data.series.length === 0 ? (
          <EmptyState
            title={t("homePage.noSeriesYet")}
            description={t("homePage.addASeriesFromThe")}
          />
        ) : (
          <PosterGrid minCardWidth={170}>
            {recentSeries.data.series.map((series, index, all) => (
              <Link
                key={series.id}
                to="/series/$id"
                params={{ id: series.id }}
                className="relative rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <AddedDayTag day={addedDayLabels(all, (row) => row.addedAt)[index] ?? null} />
                <PosterCard
                  title={series.title}
                  subtitle={series.year ? String(series.year) : null}
                  posterUrl={series.posterUrl}
                  state={seriesState(series)}
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      </section>
    ),
    outcomes: (
      <div className="mt-4 space-y-3">
      {/* AU-C01/C02: an empty outcome list and an all-green health list repeat the tiles above; they show when they say something */}
      {(showTransfers || showHealth) && (
      <div className={`grid gap-3 ${showTransfers && showHealth ? "lg:grid-cols-[minmax(0,1.3fr)_minmax(20rem,0.7fr)]" : ""}`}>
        {showTransfers && (
        <Panel
          title={t("homePage.recentTransferOutcomes")}
          description={t("homePage.theLatestCompletedImportedFailed")}
        >
          {downloads.isError && downloads.data !== undefined && <QueryErrorState error={downloads.error} onRetry={() => void downloads.refetch()} />}
          {downloads.isPending ? (
            <p className="text-ui text-ink-3">{t("common.loading")}</p>
          ) : downloads.data === undefined ? (
            <QueryErrorState error={downloads.error} onRetry={() => void downloads.refetch()} />
          ) : recentTransfers.length === 0 ? (
            <p className="text-ui text-ink-3">{t("home.recent.empty")}</p>
          ) : (
            recentTransfers.slice(0, 6).map((download) => (
              <LedgerRow
                key={download.id}
                state={
                  <StateChip tone={STATUS_TONE[download.status] ?? "neutral"}>
                    {download.status}
                  </StateChip>
                }
              >
                <p className="truncate text-ui">{download.title}</p>
                {download.failureReason && (
                  <p className="truncate text-meta text-danger">
                    {download.failureReason}
                  </p>
                )}
              </LedgerRow>
            ))
          )}
        </Panel>
        )}
        {showHealth && (
        <Panel
          title={t("homePage.systemHealth")}
          description={t("homePage.compactInfrastructureStateMediaRemains")}
        >
          {health.isError && health.data !== undefined && <QueryErrorState error={health.error} onRetry={() => void health.refetch()} />}
          {health.isPending ? (
            <p className="text-ui text-ink-3">{t("home.health.loading")}</p>
          ) : health.data === undefined ? (
            <QueryErrorState error={health.error} onRetry={() => void health.refetch()} />
          ) : (
            <div>
              {health.data.checks.map((check) => (
                <LedgerRow
                  key={check.name}
                  state={
                    <StateChip
                      tone={
                        check.status === "healthy"
                          ? "success"
                          : check.status === "degraded"
                            ? "warning"
                            : "danger"
                      }
                    >
                      {check.status}
                    </StateChip>
                  }
                  metrics={`${check.durationMs}ms`}
                >
                  <span className="text-ui text-ink-2">{check.name}</span>
                </LedgerRow>
              ))}
              <Link
                to="/system"
                className="mt-3 inline-block text-meta text-accent hover:underline"
              >{t("homePage.openSystem")}</Link>
            </div>
          )}
        </Panel>
        )}
      </div>
      )}
      <HomeStorageForecast />
      </div>
    ),
    activity: (
      <section className="mt-4">
        <ActivityFeed />
      </section>
    ),
    shadowDiff: <HomeShadowDifferences />,
    digest: <HomeActivityDigest />,
    suggestions: <HomeSuggestions />,
  };
  const PRIMARY_BLOCKS = new Set<DashboardBlockId>(["ledger", "thisWeek", "recentMovies", "recentSeries"]);
  const visibleBlocks = renderedDashboardBlocks(layout, {
    // SN012: a hidden block returns while it holds a stuck import, a failed transfer or a failing check
    ledger: activeDownloads.isSuccess && stuckImports.length > 0,
    outcomes:
      (downloads.isSuccess && recentTransfers.slice(0, 6).some((download) => download.status === "failed")) ||
      (health.isSuccess && health.data.checks.some((check) => check.status !== "healthy" && check.status !== "degraded")),
  }, unavailableBlocks);
  const primaryBlocks = visibleBlocks.filter((b) => b.resurfaced || PRIMARY_BLOCKS.has(b.id));
  const secondaryBlocks = visibleBlocks.filter((b) => !b.resurfaced && !PRIMARY_BLOCKS.has(b.id));

  const renderHomeBlock = ({ id, resurfaced }: { id: DashboardBlockId; resurfaced: boolean }) => {
    const blockLabel = DASHBOARD_BLOCKS.find((block) => block.id === id)?.label ?? id;
    const position = layout.order.indexOf(id);
    return (
      <div
        key={id}
        className={`home-block max-sm:order-3 ${resurfaced ? "mt-4 rounded-panel border border-warning/50 px-3 pb-3" : ""}`}
      >
        {resurfaced && (
          <p className="flex items-center gap-1.5 pt-2 text-meta text-ink">
            <span aria-hidden="true" className="text-warning"><UiIcon name="warning" /></span>
            <span>{t("homeBlocks.resurfaced")}</span>
          </p>
        )}
        <div className="flex items-start gap-1">
          <div className="home-block-content min-w-0 flex-1">{dashboardBlocks[id]}</div>
          {/* SN010: hide or move a block where you look at it */}
          {!resurfaced && (
            <div className="mt-3 shrink-0">
              <ActionMenu label="" accessibleLabel={t("homeBlocks.menu", { label: blockLabel })} closeOnSelect>
                <Button variant="ghost" onClick={() => setLayout(hideBlock(layout, id))}>{t("homeBlocks.hide")}</Button>
                <Button variant="ghost" disabled={position <= 0} onClick={() => setLayout(moveBlock(layout, id, -1))}>{t("dashboardCustomize.up")}</Button>
                <Button variant="ghost" disabled={position >= layout.order.length - 1} onClick={() => setLayout(moveBlock(layout, id, 1))}>{t("dashboardCustomize.down")}</Button>
              </ActionMenu>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    // VI123: on a phone what you check on the go (transfers, attention) comes first and the system
    // cards move to the bottom; wider screens keep the configured dashboard order.
    <div className="mx-auto flex min-w-0 max-w-[1600px] flex-col px-3 pb-12 sm:block md:px-4">
      <PageHeader
        displayTitle
        eyebrow={t("homePage.mediaOverview")}
        title={t("home.title")}
        subtitle={t("homePage.whatChangedInYourLibrary")}
        actions={
          <span className="flex flex-wrap items-center justify-end gap-2">
          {liveState === "live" ? (
            <StateChip tone="success">{t("homePage.liveStatus")}</StateChip>
          ) : null /* an interruption (and its reconnect) is the shell's ConnectionNotice strip */}
          {health.isError ? (
            <StateChip tone="danger">{t("homePage.healthUnavailable")}</StateChip>
          ) : health.data && health.data.status !== "healthy" ? (
            <StateChip tone={health.data.status === "degraded" ? "warning" : "danger"}>
              {statusLabel(health.data.status)}
            </StateChip>
          ) : null}
          </span>
        }
      />

      {mightNeedSetup && onboarding.isSuccess && !onboarding.isFetching && onboarding.data?.steps?.libraryItems === 0 && (
          <section aria-label={t("onboardingPage.guidedSetup")}
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-panel border border-rule bg-raised p-4">
            <h2 className="text-title font-medium">{t("onboarding.title")}</h2>
            <Link to="/onboarding"
              className="inline-flex min-h-11 items-center gap-2 rounded-control border border-info/35 px-3 text-ui font-medium text-accent hover:bg-interactive focus-visible:outline-2 focus-visible:outline-info">
              <UiIcon name="checklist" />
              {t("onboardingPage.guidedSetup")}
            </Link>
          </section>
        )}

      <RecentPages />

      <FeaturedNewcomer
        movies={unavailableBlocks.includes("recentMovies") ? undefined : recentMovies.data?.movies}
        series={unavailableBlocks.includes("recentSeries") ? undefined : recentSeries.data?.series}
      />
      <LibraryMilestone
        movies={unavailableBlocks.includes("recentMovies") ? undefined : recentMovies.data}
        series={unavailableBlocks.includes("recentSeries") ? undefined : recentSeries.data}
      />

      {/* Compact ledger-style KPI strip (hairline rules, not tall card walls) */}
      <section
        aria-label={t("homePage.operationalOverview")}
        className="mt-3 grid divide-y divide-rule rounded-panel border border-rule bg-raised max-sm:order-4 sm:grid-cols-2 sm:divide-x sm:divide-y-0 xl:grid-cols-4"
      >
        {[
          {
            label: t("downloads.active"),
            value: activeDownloads.isSuccess ? String(activeDownloads.data.total) : "—",
            icon: "download",
            to: "/downloads" as const,
            hash: "active",
            alert: false,
          },
          {
            label: t("homePage.systemHealth"),
            value: health.isSuccess
              ? `${health.data.checks.filter((check) => check.status === "healthy").length}/${health.data.checks.length}`
              : "—",
            icon: "monitor_heart",
            to: "/system" as const,
            hash: "health",
            search: healthLinkSearch(unhealthyChecks.length),
            alert: unhealthyChecks.length > 0,
          },
          {
            label: t("homePage.attentionIncidents"),
            value: attention.isSuccess ? String(attention.data.counts.open) : "—",
            icon: "warning",
            to: "/operations" as const,
            hash: "attention",
            search: { attentionState: "open" as const },
            alert: (attention.data?.counts.open ?? 0) > 0,
          },
          {
            label: t("homePage.recentTransferOutcomes"),
            value: downloads.isSuccess ? String(recentTransfers.length) : "—",
            icon: "task_alt",
            to: "/downloads" as const,
            hash: "history",
            alert: false,
          },
        ].map((metric) => (
          <Link
            key={metric.label}
            to={metric.to}
            hash={metric.hash}
            search={"search" in metric ? metric.search : {}}
            className="group flex min-w-0 items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-interactive/50 focus-visible:outline-2 focus-visible:outline-accent"
          >
            <div className="min-w-0">
              <p className="truncate text-label uppercase tracking-label text-ink-3">
                {metric.label}
              </p>
              <p className={`mt-0.5 text-title font-semibold tabular-nums ${metric.alert ? "text-warning" : "text-ink"}`}>
                {metric.value}
              </p>
            </div>
            <UiIcon name={metric.icon} className={`shrink-0 ${metric.alert ? "text-warning" : "text-ink-3 group-hover:text-accent"}`} />
          </Link>
        ))}
      </section>

      {failingChannels.map((channel) => (
        <div
          key={channel.id}
          role="alert"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-panel border border-danger/50 bg-danger/10 px-4 py-3"
        >
          <span className="flex min-w-0 items-center gap-2 text-ui text-ink">
            <UiIcon name="notifications_off" className="text-danger" />
            {t("homePage.channelFailing", {
              name: channel.name ?? t("homePage.channelUnnamed"),
              age: formatRelative(channel.since),
            })}
          </span>
          <a href={channel.href} className="shrink-0 text-meta font-medium text-accent hover:underline">
            {t("homePage.openChannel")}
          </a>
        </div>
      ))}

      {attention.isError && <QueryErrorState error={attention.error} onRetry={() => void attention.refetch()} code="HOME-ATTENTION" />}
      {openIncidents.length > 0 ? (
        <section className="mt-3 rounded-panel border border-warning/40 bg-warning/5 p-3 max-sm:order-2">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-label font-medium uppercase tracking-label text-ink-2">{t("homePage.needsAttention")}</p>
              <h2 className="mt-1 text-title font-semibold">
                {(Boolean(attentionData!.counts.open === 1) ? t("homePage.openIncident", { open: attentionData!.counts.open }) : t("homePage.openIncidents", { open: attentionData!.counts.open }))}
              </h2>
              <p className="mt-1 text-ui text-ink-2">
                {t("homePage.warningInfo", { critical: attentionData!.counts.critical > 0 &&
                  t("residual.value0_critical_feb0dc", { value0: attentionData!.counts.critical }), warning: attentionData!.counts.warning, info: attentionData!.counts.info })}</p>
            </div>
            <Link to="/operations" search={{ attentionState: "open" }} hash="attention">
              <Button variant="secondary">{t("homePage.openAttention")}</Button>
            </Link>
          </div>
          <div className="mt-3 grid gap-2 lg:grid-cols-2">
            {openIncidents.map((incident) => (
              <div
                key={incident.id}
                className="rounded-panel border border-rule bg-raised px-3 py-2.5"
              >
                <div className="flex items-start gap-2">
                  <StateChip
                    tone={
                      incident.severity === "critical"
                        ? "danger"
                        : incident.severity === "warning"
                          ? "warning"
                          : "info"
                    }
                  >
                    {t(`attentionFlow.severity.${incident.severity}`)}
                  </StateChip>
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-ui font-medium">{incident.title}</p>
                    {incident.detail && (
                      <p className="mt-0.5 line-clamp-2 text-meta text-ink-3">
                        {incident.detail}
                      </p>
                    )}
                    <p className="mt-1 text-meta text-ink-3">
                      {incident.occurrences > 1 ? `${incident.occurrences}× · ` : ""}
                      <ExactTime at={attentionSince(incident)}>
                        {t("homePage.firstSeen", { age: formatRecent(attentionSince(incident)) })}
                      </ExactTime>
                    </p>
                  </div>
                </div>
                {incident.explanation?.recommended && <p className="mt-2 break-words text-meta text-ink-2"><strong>{t("incidentExplanation.nextStep")}: </strong>{incident.explanation.recommended}</p>}
                <AttentionIncidentActions incident={incident} queryKey={attentionKey} refresh={() => refreshAttention(incident.id)} />
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* SN018: a scan or backup that runs far too long or keeps failing */}
      <HomeStuckTasks enabled={role === "admin"} />
      {/* SN115: a media type that agreed with the old stack for a week is offered for takeover */}
      <HomeTakeoverSuggestion />

      {unhealthyChecks.length > 0 && (
        <div className="mt-5 max-sm:order-2">
          <DiagnosticBanner
            code="E-HEALTH-001"
            title={t("home.diagnostic.title", { name: unhealthyChecks[0]!.name })}
          >
            {unhealthyChecks[0]!.message ?? t("home.diagnostic.generic")}
          </DiagnosticBanner>
        </div>
      )}

      {primaryBlocks.map(renderHomeBlock)}

      {secondaryBlocks.length > 0 && (
        <DisclosureSection
          title={t("ux.home.moreOverview")}
          hint={t("ux.home.moreOverviewHint")}
          badge={secondaryBlocks.length}
          className="mt-5 max-sm:order-5"
        >
          <LibraryQualityCard />
          {secondaryBlocks.map(renderHomeBlock)}
        </DisclosureSection>
      )}
      {/* SN075: the tour's third anchor */}
      <div className="max-sm:order-6" data-tour="start-customize">
        <DashboardCustomize
          layout={layout}
          onChange={setLayout}
          unavailable={unavailableBlocks}
          sync={layoutSync}
          phone={phone ? { custom: Boolean(savedLayout.phone), reset: () => saveLayout(withPhoneLayout(savedLayout, null)) } : undefined}
        />
      </div>
    </div>
  );
}
