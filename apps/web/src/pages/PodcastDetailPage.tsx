import { applicationReason } from "../i18n/application-message.js";
import type { DetailActivity } from "@mediarr/contracts";
import { hasActiveDetail, pollWhileActive } from "../lib/polling.js";
import { EpisodeTranscript } from "../components/EpisodeTranscript.js";
import { AudioPreview } from "../components/AudioPreview.js";
import { EpisodeFeedExtras } from "../components/EpisodeFeedExtras.js";
import { Fragment, useEffect, useState } from "react";
import { durationShare, isPrivateFeed, linkParts, maskFeedUrl, newSinceVisit, showRhythm } from "../lib/podcast-view.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { UiIcon } from "../components/UiIcon.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useSession, canOperate } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { PodcastEpisodeKeep, PodcastEpisodeRevision, PodcastRetentionRules, useKeepRecentImpact } from "../components/PodcastRetention.js";
import { confirmDestructive } from "../components/ConfirmHost.js";
import { formatBytes, formatDateTime, formatRelative, formatDate } from "../lib/format.js";
import {
  BACKFILL_CHOICES,
  backfillEstimateLine,
  backfillRequestBody,
  type BackfillChoice,
  type PodcastBackfillEstimate,
} from "../lib/podcast-backfill-choice.js";
import { explainFeedError } from "../lib/feed-error.js";
import { t } from "../i18n/messages.js";
import { podcastDescription } from "./PodcastsPage.js";
import { PodcastRemoval } from "./PodcastRemoval.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  Panel,
  PosterThumb,
  QueryErrorState,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { distinctEpisodeCover } from "../lib/podcast-episode-cover.js";
import { episodeFilterCount, visibleEpisodeFilters, type EpisodeFilter } from "../lib/podcast-episode-filters.js";

type Filter = EpisodeFilter;
type Sort = "newest" | "oldest" | "size-asc" | "size-desc";
const PAGE = 50;

interface Person {
  name: string;
  role: string | null;
  group: string | null;
  href: string | null;
  img: string | null;
}
interface Episode {
  identityId: string;
  sizeBytes?: number | null;
  title: string;
  enclosureUrl: string | null;
  enclosureLength: number | null;
  publishedAt: string | null;
  durationSeconds: number | null;
  season: number | null;
  episode: number | null;
  episodeType: string | null;
  description: string | null;
  imageUrl: string | null;
  link: string | null;
  chaptersUrl: string | null;
  transcriptUrl: string | null;
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  favorite?: boolean;
  listenedAt?: string | null;
  revision?: { detectedAt: string; previousUrl: string | null; previousLength: number | null } | null;
  extras: {
    persons: Person[];
    alternateEnclosures: {
      type: string | null;
      bitrate: number | null;
      title: string | null;
      sources: string[];
      default: boolean;
    }[];
  } | null;
}
interface Detail {
  activity?: DetailActivity;
  show: {
    identityId: string;
    sizeBytes?: number | null;
    title: string;
    author: string | null;
    description: string | null;
    imageUrl: string | null;
    language: string | null;
    link: string | null;
    feedUrl: string;
    categories: string[];
    explicit: boolean | null;
    monitored: boolean;
    retentionKeepRecent: number | null;
    retentionMaxAgeDays?: number | null;
    retentionListenedOnly?: boolean;
    retentionListenedDays?: number | null;
    rootFolder: string | null;
    feedAuthStored: boolean;
    feedAuthUsername: string | null;
    conditional: { etag: string | null; lastModified: string | null };
    extras: {
      persons: Person[];
      funding: { url: string; label: string | null }[];
      liveItems: {
        status: string | null;
        start: string | null;
        end: string | null;
        title: string | null;
        link: string | null;
      }[];
    };
  };
  source: {
    id: string;
    paused: boolean;
    lastCheckAt: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
    nextCheckAt: string | null;
    pollIntervalSeconds: number;
    backfill: { requested: boolean; done: boolean; processed: number } | null;
    upgrades?: boolean;
  } | null;
  episodes: Episode[];
  total: number;
  counts: Record<Exclude<Filter, "extras">, number> & { extras?: number };
  offset: number;
  limit: number;
}

function fmtDate(value: string | null): string {
  return value && Number.isFinite(Date.parse(value)) ? formatDate(value) : "—";
}
function fmtDateTime(value: string | null): string {
  return value ? formatDateTime(value) : "—";
}
function fmtDuration(seconds: number | null): string {
  if (seconds == null) return "—";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}h ${String(minutes).padStart(2, "0")}m` : t("residual.value0_min_570ce9", { value0: minutes });
}
function fmtBytes(bytes: number | null): string {
  return bytes == null ? "—" : formatBytes(bytes);
}
function messageFor(cause: unknown): string {
  return cause instanceof ApiRequestError
    ? cause.message
    : cause instanceof Error
      ? cause.message
      : t("common.error");
}
function episodeStatus(episode: Episode) {
  if (episode.fileAssetId) return <StateChip tone="success">{t("podcastDetailPage.downloaded")}</StateChip>;
  if (!episode.enclosureUrl) return <StateChip tone="neutral">{t("podcastDetailPage.noAudio")}</StateChip>;
  if (!episode.monitored) return <StateChip tone="neutral">{t("podcastDetailPage.skipped")}</StateChip>;
  if (episode.lastError) return <StateChip tone="danger">{t("podcastDetailPage.failed")}</StateChip>;
  if (episode.wanted) return <StateChip tone="wanted">{t("podcastDetailPage.wanted")}</StateChip>;
  return <StateChip tone="neutral">{t("podcastDetailPage.notWanted")}</StateChip>;
}
function episodeEvidence(episode: Episode): string {
  return [
    episode.extras?.persons.length ? episode.extras.persons.map((person) => person.name).join(", ") : null,
    episode.chaptersUrl ? "chapters" : null,
    episode.transcriptUrl ? "transcript" : null,
    episode.extras?.alternateEnclosures.length
      ? t(episode.extras.alternateEnclosures.length === 1 ? "residual.value0_alternate_enclosure_a9d937" : "residual.value0_alternate_enclosures_d69e50", { value0: episode.extras.alternateEnclosures.length })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** VI056: the moment of the previous visit to this show; the current visit is recorded on leaving. */
function usePreviousVisit(showId: string): number | null {
  const key = `mediarr.podcast.visit.${showId}`;
  const [previous] = useState<number | null>(() => {
    try {
      const value = Number(window.localStorage.getItem(key));
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    const arrived = Date.now();
    return () => {
      try {
        window.localStorage.setItem(key, String(arrived));
      } catch {
        /* private window: nothing is marked new next time */
      }
    };
  }, [key]);
  return previous;
}

/** OM081: show notes behind a fold, with web addresses as links. */
function ShowNotes({ text }: { text: string | null }) {
  const notes = text ? podcastDescription(text) : null;
  if (!notes) return null;
  return (
    <details className="mt-0.5 text-meta">
      <summary className="cursor-pointer text-ink-3 hover:text-ink">{t("podcastDetailPage.showNotes")}</summary>
      <p className="mt-1 max-w-prose whitespace-pre-line break-words text-ink-2">
        {linkParts(notes).map((part, index) =>
          part.href ? (
            <a key={index} href={part.href} target="_blank" rel="noopener noreferrer" className="text-accent underline">
              {part.text}
            </a>
          ) : (
            <span key={index}>{part.text}</span>
          )
        )}
      </p>
    </details>
  );
}

function NewMark() {
  return (
    <span className="ml-1.5 inline-flex shrink-0 items-center gap-1 text-label font-medium text-info">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-info" />
      {t("podcastDetailPage.newEpisode")}
    </span>
  );
}

export function PodcastDetailPage() {
  const { id } = useParams({ from: "/podcasts/$id" });
  const previousVisit = usePreviousVisit(id);
  const session = useSession();
  const observe = useObserveMode();
  const mutationsDisabled =
    session.data?.user.role !== "admin" || !observe.isSuccess || observe.data.observe;
  // download and feed refresh are operational: an operator may run them too (TODO 322)
  const operateDisabled =
    !canOperate(session.data?.user.role) || !observe.isSuccess || observe.data.observe;
  const qc = useQueryClient();
  const navigate = useNavigate();
  type EpisodeView = {
    episodes?: Exclude<Filter, "all">;
    episodeSort?: Exclude<Sort, "newest">;
    episodeOffset?: number;
  };
  const search = useSearch({ from: "/podcasts/$id" }) as EpisodeView;
  const filter: Filter = search.episodes ?? "all";
  const sort: Sort = search.episodeSort ?? "newest";
  const offset = search.episodeOffset ?? 0;
  const setView = (patch: { filter?: Filter; sort?: Sort; offset?: number }) => {
    const nextFilter = patch.filter ?? filter;
    const nextSort = patch.sort ?? sort;
    const nextOffset = patch.offset ?? offset;
    const out: EpisodeView = {};
    if (nextFilter !== "all") out.episodes = nextFilter;
    if (nextSort !== "newest") out.episodeSort = nextSort;
    if (nextOffset > 0) out.episodeOffset = nextOffset;
    void navigate({ to: "/podcasts/$id", params: { id }, search: out, replace: true });
  };
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const [retention, setRetention] = useState<string | null>(null);
  const retentionImpact = useKeepRecentImpact(id, retention, session.data?.user.role === "admin");
  // OM080: backfill is a deliberate choice with a count and size estimate, fetched on demand.
  const [backfillOpen, setBackfillOpen] = useState(false);
  const [backfillChoice, setBackfillChoice] = useState<BackfillChoice>("latest10");
  const backfillEstimate = useQuery({
    queryKey: ["podcast-backfill-estimate", id],
    queryFn: () => api<PodcastBackfillEstimate>(`/podcasts/${id}/backfill-estimate`),
    enabled: backfillOpen,
  });
  const detail = useQuery({
    queryKey: ["podcast", id, filter, sort, offset],
    queryFn: () =>
      api<Detail>(`/podcasts/${id}?filter=${filter}&sort=${sort}&limit=${PAGE}&offset=${offset}`),
    placeholderData: (previous) => previous,
    refetchInterval: pollWhileActive(hasActiveDetail, 15_000),
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["podcast", id] });
    void qc.invalidateQueries({ queryKey: ["podcasts"] });
  };
  const patch = useMutation({
    mutationFn: (body: {
      monitored?: boolean;
      retentionKeepRecent?: number | null;
      feedAuth?: { username: string; password: string } | null;
      upgrades?: boolean;
    }) => api(`/podcasts/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => {
      setNotice({ tone: "info", text: t("podcastDetailPage.podcastSettingsSaved") });
      invalidate();
    },
    onError: (error) => setNotice({ tone: "danger", text: messageFor(error) }),
  });
  const refresh = useMutation({
    mutationFn: () =>
      api<{ episodesInFeed: number; wanted: number }>(`/podcasts/${id}/refresh`, {
        method: "POST",
      }),
    onSuccess: (result) => {
      setNotice({
        tone: "info",
        text: t("podcastDetailPage.feedRefreshedEpisodesWanted", { episodesInFeed: result.episodesInFeed, wanted: result.wanted }),
      });
      invalidate();
    },
    onError: (error) => setNotice({ tone: "danger", text: messageFor(error) }),
  });
  const backfill = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/podcasts/${id}/backfill`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      setNotice({ tone: "info", text: t("podcastDetailPage.backfillRequested") });
      setBackfillOpen(false);
      invalidate();
      void qc.invalidateQueries({ queryKey: ["podcast-backfill-estimate", id] });
    },
    onError: (error) => setNotice({ tone: "danger", text: messageFor(error) }),
  });
  const [editingFeedUrl, setEditingFeedUrl] = useState<string | null>(null);
  const changeFeedUrl = useMutation({
    mutationFn: (feedUrl: string) =>
      api<{ episodesInFeed: number }>(`/podcasts/${id}/feed-url`, {
        method: "POST",
        body: JSON.stringify({ feedUrl }),
      }),
    onSuccess: (result) => {
      setEditingFeedUrl(null);
      setNotice({ tone: "info", text: t("podcastDetailPage.feedProblem.movedDone", { count: result.episodesInFeed }) });
      invalidate();
    },
    onError: (error) => setNotice({ tone: "danger", text: messageFor(error) }),
  });
  // OM079: after an outage every failed episode is retried with one click, not one by one
  const retryFailed = useMutation({
    mutationFn: () =>
      api<{ requested: number; queued: number; notQueued: number; reason: string | null }>(
        `/podcasts/${id}/episodes/retry-failed`,
        { method: "POST" }
      ),
    onSuccess: (result) => {
      setNotice(
        result.queued > 0
          ? {
              tone: "info",
              text: t("podcastDetailPage.retryFailedQueued", { queued: result.queued, requested: result.requested }),
            }
          : {
              tone: "danger",
              text: applicationReason(result) ?? t("podcastDetailPage.episodeWasNotQueued"),
            }
      );
      invalidate();
    },
    onError: (error) => setNotice({ tone: "danger", text: messageFor(error) }),
  });
  const download = useMutation({
    mutationFn: (episodeId: string) =>
      api<{ queued: boolean; reason: string | null }>(
        `/podcasts/${id}/episodes/${episodeId}/download`,
        { method: "POST" }
      ),
    onSuccess: (result) => {
      setNotice(
        result.queued
          ? { tone: "info", text: t("podcastDetailPage.episodeDownloadQueued") }
          : { tone: "danger", text: applicationReason(result) ?? t("podcastDetailPage.episodeWasNotQueued") }
      );
      invalidate();
    },
    onError: (error) => setNotice({ tone: "danger", text: messageFor(error) }),
  });
  const skip = useMutation({
    mutationFn: (input: { episodeId: string; skip: boolean }) =>
      api(`/podcasts/${id}/episodes/${input.episodeId}/skip`, {
        method: "POST",
        body: JSON.stringify({ skip: input.skip }),
      }),
    onSuccess: invalidate,
    onError: (error) => setNotice({ tone: "danger", text: messageFor(error) }),
  });

  if (detail.isPending)
    return <div className="mx-auto px-4 py-10 text-ink-3 md:px-5">{t("podcastDetailPage.loadingPodcast")}</div>;
  if (detail.isError)
    return (
      <div className="mx-auto px-4 py-8 md:px-5">
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} code="PODCAST" />
      </div>
    );
  const data = detail.data;
  const show = data.show;
  const feedError = explainFeedError(data.source?.lastError);
  const retentionValue =
    retention ?? (show.retentionKeepRecent == null ? "" : String(show.retentionKeepRecent));
  const pageEnd = Math.min(data.offset + data.episodes.length, data.total);
  const activeLiveItems = show.extras.liveItems.filter((item) => item.status !== "ended");
  const privateFeed = isPrivateFeed(show.feedUrl, show.feedAuthStored);
  const rhythm = showRhythm(data.episodes);
  const rhythmDay =
    rhythm.weekday === null
      ? null
      : new Intl.DateTimeFormat(intlLocale(readUiLocale()), { weekday: "long" }).format(new Date(2024, 0, 7 + rhythm.weekday));
  const longestEpisode = Math.max(0, ...data.episodes.map((episode) => episode.durationSeconds ?? 0));
  // OM083: a show whose feed numbers seasons reads per season (in date order only)
  const seasonStarts = new Set<string>();
  if ((sort === "newest" || sort === "oldest") && data.episodes.some((episode) => episode.season != null)) {
    let previousSeason: number | null | undefined;
    for (const episode of data.episodes) {
      if (episode.season !== previousSeason) seasonStarts.add(episode.identityId);
      previousSeason = episode.season;
    }
  }
  const seasonHeading = (season: number | null): string =>
    season == null ? t("podcastDetailPage.noSeason") : t("podcastDetailPage.seasonHeading", { season });

  return (
    <div className="px-4 pb-16 md:px-5">
      <Breadcrumb items={[{ label: t("podcastDetailPage.podcasts"), href: "/podcasts" }, { label: show.title }]} />
      <DetailHero
        gutter="standard"
        title={show.title}
        posterUrl={show.imageUrl}
        overview={podcastDescription(show.description)}
        meta={
          <>
          <span className="text-xs text-ink-3">
            {[
              show.author,
              show.categories.slice(0, 3).join(", "),
              show.language,
              show.explicit ? "explicit" : null,
              t("residual.value0_value1_downloaded_4ac00a", { value0: data.counts.downloaded, value1: data.counts.all }),
              t("residual.total_size_value0_8ed7ce", { value0: typeof show.sizeBytes === "number" && Number.isSafeInteger(show.sizeBytes) && show.sizeBytes >= 0 ? formatBytes(show.sizeBytes) : t("seriesPage.unknown") }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {(rhythmDay || rhythm.averageMinutes !== null) && (
            // OM089: when the show usually comes out and how long it usually runs
            <span className="text-meta text-ink-2">
              {rhythmDay && rhythm.averageMinutes !== null
                ? t("podcastDetailPage.rhythm.both", { day: rhythmDay, minutes: rhythm.averageMinutes })
                : rhythmDay
                  ? t("podcastDetailPage.rhythm.day", { day: rhythmDay })
                  : t("podcastDetailPage.rhythm.length", { minutes: rhythm.averageMinutes ?? 0 })}
            </span>
          )}
          {privateFeed && (
            // OM084: a feed with its own sign-in or token is marked, never shown in full
            <span className="inline-flex items-center gap-1 text-meta text-ink-2">
              <UiIcon name="lock" className="text-meta" />
              {t("podcastDetailPage.privateFeed")}
            </span>
          )}
          </>
        }
        state={
          data.source?.lastError ? (
            <StateChip tone="danger">{t("podcastDetailPage.feedError")}</StateChip>
          ) : activeLiveItems.some((item) => item.status === "live") ? (
            <StateChip tone="danger">{t("podcastDetailPage.live")}</StateChip>
          ) : show.monitored && !data.source?.paused ? (
            <StateChip tone="success">{t("podcastDetailPage.monitored")}</StateChip>
          ) : (
            <StateChip tone="neutral">{t("podcastDetailPage.paused")}</StateChip>
          )
        }
        actions={
          <div className="flex flex-wrap gap-1.5">
            <Button
              variant="secondary"
              disabled={mutationsDisabled || patch.isPending}
              onClick={() => patch.mutate({ monitored: !show.monitored })}
            >
              {show.monitored ? t("podcastDetailPage.pauseMonitoring") : t("podcastDetailPage.resumeMonitoring")}
            </Button>
            <Button
              disabled={operateDisabled || refresh.isPending}
              onClick={() => refresh.mutate()}
            >
              {refresh.isPending ? t("podcastDetailPage.refreshing") : t("podcastDetailPage.refreshFeed")}
            </Button>
          </div>
        }
      />

      {activeLiveItems.length > 0 && (
        <div className="mt-3 border-y border-rule py-2 text-meta">
          {activeLiveItems.map((item, index) => (
            <p key={`${item.title ?? "live"}:${index}`} className={item.status === "live" ? "text-danger" : "text-info"}>
              {item.status === "live" ? t("podcastDetailPage.liveNow") : t("podcastDetailPage.upcoming")}
              {item.start ? ` · ${fmtDateTime(item.start)}` : ""}
              {item.title ? ` · ${item.title}` : ""}
              {item.link ? (
                <>
                  {" · "}
                  <a href={item.link} target="_blank" rel="noreferrer" className="underline">{t("podcastDetailPage.open")}</a>
                </>
              ) : null}
            </p>
          ))}
        </div>
      )}
      {mutationsDisabled && (
        <p className="mt-4 text-meta text-ink-3">{t("podcastDetailPage.episodeAndFeedEvidenceRemain")}</p>
      )}
      {notice && (
        <p
          role="status"
          className={`mt-4 border-l-2 px-3 py-2 text-ui ${notice.tone === "danger" ? "border-danger bg-danger/10" : "border-info bg-info/10"}`}
        >
          {notice.text}
        </p>
      )}

      {feedError && (
        // OM076: a broken feed in plain words, with the step that fixes it
        <section
          aria-label={t("podcastDetailPage.feedProblem.label")}
          className="mt-4 rounded-panel border border-danger/40 bg-danger/10 px-3 py-2.5 text-ui"
        >
          <p className="font-medium text-ink">
            {t(`podcastDetailPage.feedProblem.${feedError.kind}`)}
            {feedError.status ? ` (HTTP ${feedError.status})` : ""}
          </p>
          {feedError.kind === "auth" && privateFeed && (
            <p className="mt-0.5 text-meta text-ink-2">{t("podcastDetailPage.privateFeedExpired")}</p>
          )}
          <p className="mt-0.5 text-meta text-ink-2">
            {data.source?.lastSuccessAt
              ? t("podcastDetailPage.feedProblem.lastSuccess", { when: formatRelative(data.source.lastSuccessAt) })
              : t("podcastDetailPage.feedProblem.neverSucceeded")}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              variant={feedError.nextStep === "retry" ? "primary" : "secondary"}
              disabled={operateDisabled || refresh.isPending}
              onClick={() => refresh.mutate()}
            >
              {t("podcastDetailPage.feedProblem.retry")}
            </Button>
            {!mutationsDisabled && (
              <Button
                variant={feedError.nextStep === "updateUrl" ? "primary" : "secondary"}
                aria-expanded={editingFeedUrl !== null}
                onClick={() => setEditingFeedUrl(editingFeedUrl === null ? show.feedUrl : null)}
              >
                {t("podcastDetailPage.feedProblem.updateUrl")}
              </Button>
            )}
          </div>
          {editingFeedUrl !== null && (
            <form
              className="mt-2 flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (editingFeedUrl.trim()) changeFeedUrl.mutate(editingFeedUrl.trim());
              }}
            >
              <TextInput
                aria-label={t("podcastDetailPage.feedProblem.newUrl")}
                className="min-w-0 flex-1"
                type="url"
                value={editingFeedUrl}
                onChange={(event) => setEditingFeedUrl(event.target.value)}
              />
              <Button type="submit" variant="primary" disabled={changeFeedUrl.isPending || !editingFeedUrl.trim()}>
                {changeFeedUrl.isPending ? t("podcastDetailPage.feedProblem.checking") : t("podcastDetailPage.feedProblem.save")}
              </Button>
            </form>
          )}
        </section>
      )}

      <details className="mt-4 border-y border-rule py-2">
        <summary className="cursor-pointer text-ui font-medium">{t("podcastDetailPage.subscriptionSettingsFeedDiagnostics")}</summary>
        <div className="mt-3 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(24rem,0.7fr)]">
          <Panel
            title={t("podcastDetailPage.subscription")}
            description={t("podcastDetailPage.monitoringRetentionAndBackfillRemain")}
          >
            <div className="grid gap-3">
              <Toggle
                id="podcast-monitored"
                label={t("podcastDetailPage.monitorFeed")}
                checked={show.monitored}
                onChange={(value) => patch.mutate({ monitored: value })}
                disabled={mutationsDisabled || patch.isPending}
              />
              {data.source && (
                <Toggle
                  id="podcast-upgrades"
                  label={t("podcastDetailPage.takeRevisedEpisodesAutomatically")}
                  checked={data.source.upgrades ?? false}
                  onChange={(value) => patch.mutate({ upgrades: value })}
                  disabled={mutationsDisabled || patch.isPending}
                />
              )}
              <label className="grid gap-1 text-meta text-ink-2">{t("podcastDetailPage.keepRecentEpisodes")}<div className="flex gap-2">
                  <TextInput
                    type="number"
                    min={1}
                    value={retentionValue}
                    onChange={(event) => setRetention(event.target.value)}
                    placeholder={t("podcastDetailPage.unlimited")}
                  />
                  <Button
                    variant="secondary"
                    disabled={mutationsDisabled || patch.isPending || retention === null}
                    onClick={async () => {
                      // OM077: saving a rule that removes files asks first, naming what goes.
                      const removing = retentionImpact.data?.candidateCount ?? 0;
                      if (removing > 0 && retentionImpact.sentence) {
                        const ok = await confirmDestructive(
                          `${t("podcastRetention.confirmQuestion")} ${retentionImpact.sentence}`,
                          { confirmLabel: t("podcastRetention.confirmSave") }
                        );
                        if (!ok) return;
                      }
                      patch.mutate({
                        retentionKeepRecent: retentionValue.trim() ? Number(retentionValue) : null,
                      });
                      setRetention(null);
                    }}
                  >{t("podcastDetailPage.save")}</Button>
                </div>
              </label>
              {retention !== null && retentionImpact.sentence && (
                <p role="status" className={`text-meta ${(retentionImpact.data?.candidateCount ?? 0) > 0 ? "text-warning" : "text-ink-3"}`}>
                  {retentionImpact.sentence}
                </p>
              )}
              <PodcastRetentionRules
                showId={id}
                maxAgeDays={show.retentionMaxAgeDays ?? null}
                listenedOnly={show.retentionListenedOnly ?? false}
                listenedDays={show.retentionListenedDays ?? null}
                disabled={mutationsDisabled}
              />
              {backfillOpen && (
                <fieldset className="grid gap-2 rounded-panel border border-rule p-3" disabled={mutationsDisabled || backfill.isPending}>
                  <legend className="px-1 text-meta font-medium">{t("podcastBackfill.legend")}</legend>
                  {backfillEstimate.isPending ? (
                    <p role="status" className="text-meta text-ink-3">{t("podcastBackfill.estimating")}</p>
                  ) : backfillEstimate.isError ? (
                    <p role="alert" className="text-meta text-danger">{t("podcastBackfill.estimateFailed")}</p>
                  ) : (
                    <>
                      <div role="group" aria-label={t("podcastBackfill.legend")} className="grid gap-2 sm:grid-cols-3">
                        {BACKFILL_CHOICES.map((choice) => (
                          <Button
                            key={choice}
                            variant={backfillChoice === choice ? "primary" : "secondary"}
                            aria-pressed={backfillChoice === choice}
                            className="h-auto flex-col items-start py-2 text-left"
                            onClick={() => setBackfillChoice(choice)}
                          >
                            <span className="font-medium">{t(`podcastBackfill.choice.${choice}`)}</span>
                            <span className="text-meta">{backfillEstimateLine(backfillEstimate.data[choice])}</span>
                          </Button>
                        ))}
                      </div>
                      <p className="text-meta text-ink-3">
                        {t("podcastBackfill.note", { count: backfillEstimate.data.alreadyDownloaded })}
                      </p>
                    </>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      disabled={mutationsDisabled || backfill.isPending || !backfillEstimate.isSuccess || backfillEstimate.data[backfillChoice].episodes === 0}
                      onClick={() => backfill.mutate(backfillRequestBody(backfillChoice, backfillEstimate.data))}
                    >{t("podcastBackfill.start")}</Button>
                    <Button variant="ghost" onClick={() => setBackfillOpen(false)}>{t("podcastBackfill.cancel")}</Button>
                  </div>
                </fieldset>
              )}
              <div className="flex flex-wrap gap-2">
                {!backfillOpen && (
                  <Button
                    variant="secondary"
                    disabled={mutationsDisabled || backfill.isPending}
                    aria-expanded={backfillOpen}
                    onClick={() => setBackfillOpen(true)}
                  >{t("podcastBackfill.open")}</Button>
                )}
                <PodcastRemoval
                  kind="unsubscribe"
                  key={`${session.data?.user.id ?? "anonymous"}:${id}`}
                  actorId={session.data?.user.id ?? null}
                  showId={id}
                  canDelete={
                    !mutationsDisabled &&
                    session.isSuccess &&
                    detail.isSuccess &&
                    !detail.isPlaceholderData &&
                    show.identityId === id
                  }
                  onComplete={() => {
                    void qc.invalidateQueries({ queryKey: ["podcasts"] });
                    void navigate({ to: "/podcasts" });
                  }}
                />
              </div>
            </div>
          </Panel>
          <Panel title={t("podcastDetailPage.feedEvidence")} description={t("podcastDetailPage.runtimePollingSourceLinksAnd")}>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-meta">
              <dt className="text-ink-3">{t("podcastDetailPage.lastCheck")}</dt>
              <dd>{fmtDateTime(data.source?.lastCheckAt ?? null)}</dd>
              <dt className="text-ink-3">{t("podcastDetailPage.lastSuccess")}</dt>
              <dd>{fmtDateTime(data.source?.lastSuccessAt ?? null)}</dd>
              <dt className="text-ink-3">{t("podcastDetailPage.nextCheck")}</dt>
              <dd>{fmtDateTime(data.source?.nextCheckAt ?? null)}</dd>
              <dt className="text-ink-3">{t("podcastDetailPage.pollInterval")}</dt>
              <dd>{data.source ? `${Math.round(data.source.pollIntervalSeconds / 3600)}h` : "—"}</dd>
              <dt className="text-ink-3">{t("podcastDetailPage.feedAuth")}</dt>
              <dd className="flex flex-wrap items-center gap-2">
                {show.feedAuthStored
                  ? `stored${show.feedAuthUsername ? ` · ${show.feedAuthUsername}` : ""}`
                  : t("podcastDetailPage.none")}
                {show.feedAuthStored && (
                  <Button
                    variant="ghost"
                    disabled={mutationsDisabled || patch.isPending}
                    onClick={() => patch.mutate({ feedAuth: null })}
                  >{t("podcastDetailPage.clearAuth")}</Button>
                )}
              </dd>
              <dt className="text-ink-3">{t("podcastDetailPage.conditionalGet")}</dt>
              <dd>{show.conditional.etag || show.conditional.lastModified ? t("podcastDetailPage.active") : t("podcastDetailPage.notRecorded")}</dd>
              <dt className="text-ink-3">{t("podcastDetailPage.feed")}</dt>
              <dd className="break-all">
                {privateFeed ? (
                  <span className="text-ink-2">{maskFeedUrl(show.feedUrl)}</span>
                ) : (
                  <a href={show.feedUrl} target="_blank" rel="noreferrer" className="text-accent underline">
                    {show.feedUrl}
                  </a>
                )}
              </dd>
              {show.link && (
                <>
                  <dt className="text-ink-3">{t("podcastDetailPage.website")}</dt>
                  <dd>
                    <a href={show.link} target="_blank" rel="noreferrer" className="text-accent underline">{t("podcastDetailPage.openPodcastSite")}</a>
                  </dd>
                </>
              )}
            </dl>
            {show.extras.persons.length > 0 && (
              <div className="mt-3 border-t border-rule pt-2 text-meta text-ink-2">
                <span className="text-ink-3">{t("podcastDetailPage.people")}</span>
                {show.extras.persons.map((person, index) => (
                  <span key={`${person.name}:${index}`}>
                    {index ? ", " : ""}
                    {person.href ? (
                      <a href={person.href} target="_blank" rel="noreferrer" className="text-accent underline">
                        {person.name}
                      </a>
                    ) : (
                      person.name
                    )}
                    {person.role ? ` (${person.role})` : ""}
                  </span>
                ))}
              </div>
            )}
            {show.extras.funding.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-meta">
                {show.extras.funding.map((funding) => (
                  <a key={funding.url} href={funding.url} target="_blank" rel="noreferrer" className="text-accent underline">
                    {funding.label ?? t("podcastDetailPage.funding")}
                  </a>
                ))}
              </div>
            )}
            {data.source?.lastError && (
              <p className="mt-2 text-meta text-danger">{data.source.lastError}</p>
            )}
          </Panel>
        </div>
      </details>

      <section className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("podcastDetailPage.episodeFilter")}>
            {visibleEpisodeFilters(data.counts, filter).map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={filter === item}
                onClick={() => setView({ filter: item, offset: 0 })}
                className={`min-h-8 rounded-control border px-2.5 text-meta ${filter === item ? "border-accent/60 bg-accent-muted font-medium text-ink" : "border-rule text-ink-3 hover:text-ink"}`}
              >
                {item} <span className="ml-1">{episodeFilterCount(data.counts, item)}</span>
              </button>
            ))}
          </div>
          {data.counts.failed > 0 && (
            <Button
              variant="secondary"
              disabled={operateDisabled || retryFailed.isPending}
              aria-busy={retryFailed.isPending}
              onClick={() => retryFailed.mutate()}
            >
              {t("podcastDetailPage.retryAllFailed", { count: data.counts.failed })}
            </Button>
          )}
          <SelectInput
            aria-label={t("podcastDetailPage.episodeSort")}
            className="w-auto min-w-32"
            value={sort}
            onChange={(event) => setView({ sort: event.target.value as Sort, offset: 0 })}
          >
            <option value="newest">{t("podcastDetailPage.newest")}</option>
            <option value="oldest">{t("podcastDetailPage.oldest")}</option>
            <option value="size-desc">{t("podcastDetailPage.sizeLargestFirst")}</option>
            <option value="size-asc">{t("podcastDetailPage.sizeSmallestFirst")}</option>
          </SelectInput>
        </div>

        {data.episodes.length === 0 ? (
          <EmptyState title={t("podcastDetailPage.noEpisodesInThisView")} description={t("podcastDetailPage.adjustTheFilterOrRefresh")} />
        ) : (
          <>
            <div role="region" aria-label={t("podcastDetailPage.podcastEpisodes")} tabIndex={0} className="hidden overflow-x-auto border-t border-rule focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent md:block">
              <table className="w-full min-w-[1050px] border-collapse text-meta">
                <thead>
                  <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                    <th className="w-20 py-1.5 pr-3 text-left font-medium">{t("podcastDetailPage.episode")}</th>
                    <th className="py-1.5 pr-3 text-left font-medium">{t("podcastDetailPage.title")}</th>
                    <th className="w-32 py-1.5 pr-3 text-left font-medium">{t("podcastDetailPage.published")}</th>
                    <th className="w-24 py-1.5 pr-3 text-right font-medium">{t("podcastDetailPage.duration")}</th>
                    <th className="w-24 py-1.5 pr-3 text-right font-medium">{t("podcastDetailPage.downloadSize")}</th>
                    <th className="w-28 py-1.5 pr-3 text-right font-medium">{t("podcastDetailPage.totalSize")}</th>
                    <th className="w-28 py-1.5 pr-3 text-left font-medium">{t("podcastDetailPage.state")}</th>
                    <th className="w-52 py-1.5 text-right font-medium">{t("podcastDetailPage.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.episodes.map((episode) => {
                    const evidence = episodeEvidence(episode);
                    return (
                      <Fragment key={episode.identityId}>
                      {seasonStarts.has(episode.identityId) && (
                        <tr className="border-b border-rule bg-raised/60">
                          <th colSpan={8} scope="colgroup" className="py-1.5 pr-3 text-left text-meta font-semibold text-ink-2">
                            {seasonHeading(episode.season)}
                          </th>
                        </tr>
                      )}
                      <tr
                        className="border-b border-rule align-middle hover:bg-interactive/30"
                      >
                        <td className="py-2 pr-3 text-meta text-ink-2">
                          {episode.season != null || episode.episode != null
                            ? [episode.season != null ? `S${episode.season}` : null, episode.episode != null ? `E${episode.episode}` : null].filter(Boolean).join(" ")
                            : "—"}
                        </td>
                        <td className="min-w-0 py-2 pr-3">
                          <div className="flex min-w-0 items-center gap-2">
                            {/* OM090: the episode's own cover when it differs from the show's */}
                            {distinctEpisodeCover(episode.imageUrl, show.imageUrl) ? (
                              <PosterThumb posterUrl={distinctEpisodeCover(episode.imageUrl, show.imageUrl)} resourceRef={`podcast-episode:${episode.identityId}`} />
                            ) : null}
                            <p className="truncate font-medium">{episode.title}</p>
                            {newSinceVisit(episode.publishedAt, previousVisit) && <NewMark />}
                          </div>
                          {evidence && <p className="truncate text-meta text-ink-3">{evidence}</p>}
                          <ShowNotes text={episode.description} />
                          <EpisodeFeedExtras showId={id} episodeId={episode.identityId} hasChapters={Boolean(episode.chaptersUrl)} hasTranscript={Boolean(episode.transcriptUrl)} />
                          {episode.lastError && !episode.fileAssetId && (
                            <p className="truncate text-meta text-danger">{episode.lastError}</p>
                          )}
                        </td>
                        <td className="py-2 pr-3 text-meta text-ink-3">
                          {fmtDate(episode.publishedAt)}
                        </td>
                        <td className="py-2 pr-3 text-right text-meta text-ink-2">
                          {fmtDuration(episode.durationSeconds)}
                          {durationShare(episode.durationSeconds, longestEpisode) !== null && (
                            // VI057: the length against the longest episode on this page
                            <span aria-hidden="true" className="mt-1 ml-auto block h-0.5 w-16 overflow-hidden rounded-full bg-interactive">
                              <span
                                className="block h-full rounded-full bg-ink-3"
                                style={{ width: `${Math.round(durationShare(episode.durationSeconds, longestEpisode)! * 100)}%` }}
                              />
                            </span>
                          )}
                        </td>
                        <td className="py-2 pr-3 text-right text-meta text-ink-2">
                          {fmtBytes(episode.enclosureLength)}
                        </td>
                        <td className="py-2 pr-3 text-right text-meta text-ink-2">
                          {typeof episode.sizeBytes === "number" && Number.isSafeInteger(episode.sizeBytes) && episode.sizeBytes >= 0 ? formatBytes(episode.sizeBytes) : t("podcastDetailPage.unknown")}
                        </td>
                        <td className="py-2 pr-3">{episodeStatus(episode)}</td>
                        <td className="py-1 text-right">
                          <div className="flex justify-end gap-1">
                            {!episode.fileAssetId && episode.enclosureUrl && (
                              <Button
                                variant="secondary"
                                disabled={operateDisabled || download.isPending}
                                onClick={() => download.mutate(episode.identityId)}
                              >
                                {episode.lastError ? t("podcastDetailPage.retry") : t("podcastDetailPage.download")}
                              </Button>
                            )}
                            {!episode.fileAssetId && episode.enclosureUrl && (
                              <Button
                                variant="ghost"
                                disabled={mutationsDisabled || skip.isPending}
                                onClick={() =>
                                  skip.mutate({ episodeId: episode.identityId, skip: episode.monitored })
                                }
                              >
                                {episode.monitored ? t("podcastDetailPage.skip") : t("podcastDetailPage.unskip")}
                              </Button>
                            )}
                            {episode.fileAssetId && (
                              <EpisodeTranscript
                                showId={id}
                                episodeId={episode.identityId}
                                disabled={mutationsDisabled}
                              />
                            )}
                            {episode.fileAssetId && episode.revision && (
                              <PodcastEpisodeRevision
                                showId={id}
                                episodeId={episode.identityId}
                                title={episode.title}
                                detectedAt={episode.revision.detectedAt}
                                disabled={mutationsDisabled}
                                onChanged={invalidate}
                              />
                            )}
                            {episode.fileAssetId && episode.revision && (
                              <PodcastRemoval
                                key={`revision:${episode.identityId}:${episode.fileAssetId}`}
                                kind="recycle"
                                replaceWithRevision
                                actorId={session.data?.user.id ?? null}
                                showId={id}
                                episodeId={episode.identityId}
                                fileAssetId={episode.fileAssetId}
                                canDelete={!mutationsDisabled && session.isSuccess && show.identityId === id}
                                onComplete={(note) => { setNotice({ tone: "info", text: note ?? t("podcastDetailPage.oldVersionRecycledTheRevised") }); invalidate(); }}
                              />
                            )}
                            {episode.fileAssetId && <AudioPreview key={`preview:${episode.identityId}:${episode.fileAssetId}`} target={{ kind: "podcast", showId: id, episodeId: episode.identityId }} readReady={detail.isSuccess && detail.fetchStatus === "idle" && show.identityId === id} />}
                            {episode.fileAssetId && (
                              <PodcastEpisodeKeep
                                showId={id}
                                episodeId={episode.identityId}
                                title={episode.title}
                                favorite={episode.favorite ?? false}
                                listened={Boolean(episode.listenedAt)}
                                disabled={mutationsDisabled}
                                onChanged={invalidate}
                              />
                            )}
                            {episode.fileAssetId && <PodcastRemoval
                              key={`${session.data?.user.id ?? "anonymous"}:${id}:${episode.identityId}:${episode.fileAssetId}`}
                              kind="recycle" actorId={session.data?.user.id ?? null} showId={id}
                              episodeId={episode.identityId} fileAssetId={episode.fileAssetId}
                              canDelete={!mutationsDisabled && session.isSuccess && show.identityId === id}
                              onComplete={() => { setNotice({ tone: "info", text: t("podcastDetailPage.episodeAttachmentRemoved") }); invalidate(); }}
                            />}
                          </div>
                        </td>
                      </tr>
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="divide-y divide-rule border-y border-rule md:hidden">
              {data.episodes.map((episode) => {
                const evidence = episodeEvidence(episode);
                return (
                  <div key={episode.identityId} className="py-3">
                    {seasonStarts.has(episode.identityId) && (
                      <p className="mb-2 text-meta font-semibold text-ink-2">{seasonHeading(episode.season)}</p>
                    )}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center">
                          <p className="text-ui font-medium">{episode.title}</p>
                          {newSinceVisit(episode.publishedAt, previousVisit) && <NewMark />}
                        </div>
                        <p className="mt-0.5 text-meta text-ink-3">
                          {[fmtDate(episode.publishedAt), fmtDuration(episode.durationSeconds)]
                            .filter((value) => value !== "—")
                            .join(" · ")}
                        </p>
                        {evidence && <p className="mt-0.5 text-meta text-ink-3">{evidence}</p>}
                        <p className="mt-1 text-meta text-ink-2">{t("podcastDetailPage.downloadSize2", { fmtBytes: fmtBytes(episode.enclosureLength) })}</p>
                        <p className="mt-1 text-meta text-ink-2">{t("podcastDetailPage.totalSize2", { value: typeof episode.sizeBytes === "number" && Number.isSafeInteger(episode.sizeBytes) && episode.sizeBytes >= 0 ? formatBytes(episode.sizeBytes) : t("seriesPage.unknown") })}
                        </p>
                      </div>
                      {episodeStatus(episode)}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {episode.fileAssetId && <PodcastRemoval
                        key={`${session.data?.user.id ?? "anonymous"}:${id}:${episode.identityId}:${episode.fileAssetId}`}
                        kind="recycle" actorId={session.data?.user.id ?? null} showId={id}
                        episodeId={episode.identityId} fileAssetId={episode.fileAssetId}
                        canDelete={!mutationsDisabled && session.isSuccess && show.identityId === id}
                        onComplete={() => { setNotice({ tone: "info", text: t("podcastDetailPage.episodeAttachmentRemoved") }); invalidate(); }}
                      />}
                      {!episode.fileAssetId && episode.enclosureUrl && (
                        <Button
                          variant="secondary"
                          disabled={operateDisabled || download.isPending}
                          onClick={() => download.mutate(episode.identityId)}
                        >
                          {episode.lastError ? t("podcastDetailPage.retry") : t("podcastDetailPage.download")}
                        </Button>
                      )}
                      {!episode.fileAssetId && episode.enclosureUrl && (
                        <Button
                          variant="ghost"
                          disabled={mutationsDisabled || skip.isPending}
                          onClick={() =>
                            skip.mutate({ episodeId: episode.identityId, skip: episode.monitored })
                          }
                        >
                          {episode.monitored ? t("podcastDetailPage.skip") : t("podcastDetailPage.unskip")}
                        </Button>
                      )}
                      {episode.fileAssetId && episode.revision && (
                        <PodcastEpisodeRevision
                          showId={id}
                          episodeId={episode.identityId}
                          title={episode.title}
                          detectedAt={episode.revision.detectedAt}
                          disabled={mutationsDisabled}
                          onChanged={invalidate}
                        />
                      )}
                      {episode.fileAssetId && episode.revision && (
                        <PodcastRemoval
                          key={`revision:${episode.identityId}:${episode.fileAssetId}`}
                          kind="recycle"
                          replaceWithRevision
                          actorId={session.data?.user.id ?? null}
                          showId={id}
                          episodeId={episode.identityId}
                          fileAssetId={episode.fileAssetId}
                          canDelete={!mutationsDisabled && session.isSuccess && show.identityId === id}
                          onComplete={(note) => { setNotice({ tone: "info", text: note ?? t("podcastDetailPage.oldVersionRecycledTheRevised") }); invalidate(); }}
                        />
                      )}
                      {episode.fileAssetId && <AudioPreview key={`preview:${episode.identityId}:${episode.fileAssetId}`} target={{ kind: "podcast", showId: id, episodeId: episode.identityId }} readReady={detail.isSuccess && detail.fetchStatus === "idle" && show.identityId === id} />}
                      {episode.fileAssetId && (
                        <PodcastEpisodeKeep
                          showId={id}
                          episodeId={episode.identityId}
                          title={episode.title}
                          favorite={episode.favorite ?? false}
                          listened={Boolean(episode.listenedAt)}
                          disabled={mutationsDisabled}
                          onChanged={invalidate}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {data.total > PAGE && (
          <nav
            aria-label={t("podcastDetailPage.episodePagination")}
            className="mt-3 flex items-center justify-between gap-3 border-t border-rule pt-2"
          >
            <Button
              variant="secondary"
              disabled={data.offset === 0}
              onClick={() => setView({ offset: Math.max(0, data.offset - PAGE) })}
            >{t("podcastDetailPage.previousPage")}</Button>
            <span className="text-meta text-ink-3">
              {t("podcastDetailPage.of", { offset: data.offset + 1, pageEnd, total: data.total })}
            </span>
            <Button
              variant="secondary"
              disabled={pageEnd >= data.total}
              onClick={() => setView({ offset: data.offset + PAGE })}
            >{t("podcastDetailPage.nextPage")}</Button>
          </nav>
        )}
      </section>
    </div>
  );
}
