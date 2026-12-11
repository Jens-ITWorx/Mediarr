import { ComicArchiveProfileSettings } from "../components/ComicArchiveProfileSettings.js";
import { ComicCreatorCredits } from "../components/ComicCreators.js";
import { useUrlParam } from "../lib/url-state.js";
import { ReadingProgressDialog, captureReadingTarget, type CapturedReadingTarget } from "../components/ReadingProgressDialog.js";
import { autoFocusWithFinePointer } from "../lib/pointer.js";
import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, canOperate } from "../auth.js";
import { api } from "../lib/api.js";
import { MediaSearchActions } from "../components/MediaSearchActions.js";
import { formatBytes, formatDate, formatDateTime } from "../lib/format.js";
import { comicSeriesStatusLabel, latestIssueDate, splitMainNumbering } from "../lib/comic-series-status.js";
import { foldComicVariants } from "../lib/comic-variants.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { sortBySize } from "../lib/size-sort.js";
import { WhyPanel } from "../components/WhyPanel.js";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { RelatedMedia } from "../components/RelatedMedia.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  QueryErrorState,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { ComicInfoCheck } from "../components/ComicInfoCheck.js";
import { ComicKnownIssues } from "../components/ComicKnownIssues.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";

interface ComicSeriesDetail {
  identity_id: string;
  title: string;
  publisher: string | null;
  start_year: number | null;
  description: string | null;
  status: string;
  monitored: number;
  monitor_new_issues: number;
  total_issues: number | null;
  posterUrl: string | null;
}
type ComicIssueAvailability = "registered" | "recorded-missing" | "unlinked";
interface ComicIssue {
  identityId: string;
  issueIdentifier: string;
  issueKind: string;
  editionType: string;
  title: string | null;
  coverDate: string | null;
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
  detectedArchiveFormat: "cbz" | "cbr" | "pdf" | null;
  observedPageCount: number | null;
  observedPageCountSource: string | null;
  declaredPageCount: number | null;
  declaredPageCountSource: string | null;
  posterUrl: string | null;
}
interface ComicSeriesIssue extends ComicIssue {
  availability: ComicIssueAvailability;
  sizeBytes?: number | null;
}
interface ComicIssueDetail extends ComicSeriesIssue {
  file: {
    id: string;
    path: string;
    sizeBytes: number | null;
    verifiedAt: string | null;
    missingSince: string | null;
    discoveredAt: string;
  } | null;
}
interface AcquireResult {
  grabbed: boolean;
}

function issueState(issue: ComicSeriesIssue, wantedIds: Set<string>) {
  const wanted = issue.availability === "recorded-missing"
    ? issue.wanted
    : wantedIds.has(issue.identityId);
  if (issue.availability === "registered") return <StateChip tone="success">{t("comicDetailPage.fileRegistered")}</StateChip>;
  if (issue.availability === "recorded-missing")
    return (
      <span className="inline-flex flex-wrap gap-1.5">
        <StateChip tone="warning">{t("comicDetailPage.recordedMissing")}</StateChip>
        {wanted && <StateChip tone="wanted">{t("comicDetailPage.wanted")}</StateChip>}
      </span>
    );
  if (wanted) return <StateChip tone="wanted">{t("comicDetailPage.wanted")}</StateChip>;
  if (issue.monitored) return <StateChip tone="info">{t("comicDetailPage.monitored")}</StateChip>;
  return <StateChip tone="neutral">{t("comicDetailPage.unmonitored")}</StateChip>;
}

/** OM069: the folded variant covers of one issue, each with its cover and file state. */
function ComicVariantList({ variants, seriesTitle }: { variants: ComicSeriesIssue[]; seriesTitle: string }) {
  return (
    <ul aria-label={t("comicVariants.list")} className="flex flex-wrap gap-3">
      {variants.map((variant) => (
        <li key={variant.identityId} className="w-28">
          {variant.posterUrl ? (
            <img
              src={variant.posterUrl}
              alt={t("comicVariants.coverOf", { title: `${seriesTitle} #${variant.issueIdentifier}` })}
              className="aspect-[2/3] w-full rounded-control border border-rule object-cover"
              loading="lazy"
            />
          ) : (
            <div className="grid aspect-[2/3] w-full place-items-center rounded-control border border-dashed border-rule text-meta text-ink-3">
              {t("comicVariants.noCover")}
            </div>
          )}
          <p className="mt-1 text-meta font-medium text-ink">#{variant.issueIdentifier}</p>
          <p className="text-meta text-ink-3">
            {variant.availability === "registered"
              ? t("comicVariants.onDisk")
              : variant.availability === "recorded-missing"
                ? t("comicDetailPage.recordedMissing")
                : t("comicVariants.noFile")}
          </p>
        </li>
      ))}
    </ul>
  );
}

function IssueFileFacts({ issue }: { issue: ComicIssue }) {
  const facts = [
    issue.detectedArchiveFormat
      ? t("comicDetailPage.archiveFormat", { format: issue.detectedArchiveFormat.toUpperCase() })
      : null,
    issue.observedPageCount == null
      ? null
      : t("comicDetailPage.observedPages", { count: issue.observedPageCount }),
    issue.declaredPageCount == null
      ? null
      : t("comicDetailPage.declaredPages", { count: issue.declaredPageCount }),
  ].filter(Boolean);
  if (facts.length === 0 && (issue.observedPageCount == null || issue.observedPageCount > 3))
    return null;
  return (
    <span className="mt-0.5 block text-xs text-ink-3">
      {facts.join(" · ")}
      {issue.observedPageCount != null && issue.observedPageCount <= 3 && (
        <span className="ml-1 text-warning">
          {t("comicDetailPage.veryFewObservedPages", { count: issue.observedPageCount })}
        </span>
      )}
    </span>
  );
}

export function ComicDetailPage() {
  const { id } = useParams({ from: "/comics/$id" });
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.comics.issues.size-sort");
  const qc = useQueryClient();
  const session = useSession();
  const [readingTarget, setReadingTarget] = useState<CapturedReadingTarget | null>(null);
  const isAdmin = session.data?.user.role === "admin";
  const [issueParam, setIssueParam] = useUrlParam<string>("issue", "");
  const selectedIssue = issueParam || null;
  const setSelectedIssue = (value: string | null) => setIssueParam(value ?? "");
  const [openVariants, setOpenVariants] = useState<ReadonlySet<string>>(new Set());
  const toggleVariants = (issueId: string) =>
    setOpenVariants((current) => {
      const next = new Set(current);
      if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
  const [issueModalOpen, setIssueModalOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const issueHeading = useRef<HTMLHeadingElement>(null);
  const issueForm = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (selectedIssue) issueHeading.current?.focus();
  }, [selectedIssue]);

  const detail = useQuery({
    queryKey: ["comics", "series", id],
    queryFn: ({ signal }) =>
      api<{ series: ComicSeriesDetail; issues: ComicSeriesIssue[] }>(`/comics/series/${id}`, { signal }),
  });
  const wanted = useQuery({
    queryKey: ["comics", "wanted", id],
    queryFn: ({ signal }) => api<{ wanted: ComicIssue[] }>(`/comics/series/${id}/wanted`, { signal }),
  });
  const issueDetail = useQuery({
    queryKey: ["comics", "issue", id, selectedIssue],
    queryFn: ({ signal }) =>
      api<{ issue: ComicIssueDetail }>(`/comics/series/${id}/issues/${selectedIssue}`, { signal }),
    enabled: Boolean(selectedIssue),
  });
  const observe = useObserveMode({ enabled: canOperate(session.data?.user.role) });
  const effectsDisabled =
    !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  // a metadata refresh is operational: operators may run it (TODO 322)
  const refreshDisabled =
    !canOperate(session.data?.user.role) ||
    observe.isPending ||
    observe.isError ||
    observe.data?.observe === true;
  const disabledReason = !isAdmin
    ? t("comicDetailPage.administratorAccessIsRequiredFor")
    : observe.data?.observe
      ? t("comicDetailPage.shadowObserveIsActiveComic")
      : t("comicDetailPage.runtimeEffectStateMustBe");

  const monitor = useMutation({
    mutationFn: (monitored: boolean) =>
      api(`/comics/series/${id}/monitored`, { method: "PUT", body: JSON.stringify({ monitored }) }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["comics"] });
      setNotice(t("residual.monitoring_updated_342f18"));
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const refresh = useMutation({
    mutationFn: () => api(`/comics/series/${id}/refresh`, { method: "POST" }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["comics", "series", id] });
      setNotice(t("residual.metadata_refresh_completed_4aedc9"));
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const addIssue = useMutation({
    mutationFn: (body: { issueIdentifier: string; title?: string; coverDate?: string }) =>
      api(`/comics/series/${id}/issues`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["comics", "series", id] }),
        qc.invalidateQueries({ queryKey: ["comics", "wanted", id] }),
      ]);
      issueForm.current?.reset();
      setIssueModalOpen(false);
      setNotice(t("residual.issue_added_d70270"));
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const searchWanted = useMutation({
    mutationFn: async (issues: ComicIssue[]) => {
      const bounded = issues.slice(0, 25);
      let grabbed = 0;
      let noMatch = 0;
      let failed = 0;
      for (const issue of bounded) {
        try {
          const result = await api<AcquireResult>("/search/acquire", {
            method: "POST",
            body: JSON.stringify({ resourceRef: `comic-issue:${issue.identityId}` }),
          });
          if (result.grabbed) grabbed += 1;
          else noMatch += 1;
        } catch {
          failed += 1;
        }
      }
      return { requested: bounded.length, grabbed, noMatch, failed };
    },
    onSuccess: (result) =>
      setNotice(
        t("residual.wanted_search_value0_grabbed_value1_no_match_value2__b36389", { value0: result.grabbed, value1: result.noMatch, value2: result.failed, value3: result.requested === 25 ? t("residual.first_25_processed_4888c7") : "" })
      ),
    onError: (error: Error) => setNotice(error.message),
  });

  if (detail.isPending)
    return (
      <div className="mx-auto px-4 py-10 text-ink-3 md:px-5">{t("comicDetailPage.loadingComicSeries")}</div>
    );
  if (detail.isError)
    return (
      <div className="mx-auto px-4 py-8 md:px-5">
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      </div>
    );

  const readingSourceCurrent = () => {
    if (!readingTarget || readingTarget.domain !== "comic" || readingTarget.parentId !== id) return false;
    const state = qc.getQueryState<{ series: ComicSeriesDetail; issues: ComicSeriesIssue[] }>(["comics", "series", id]), issue = qc.getQueryState<{ issue: ComicIssueDetail }>(["comics", "issue", id, readingTarget.identityId]);
    return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && state.data?.series.identity_id === id && state.data.issues.some(value => value.identityId === readingTarget.identityId && value.fileAssetId === readingTarget.fileAssetId) && issue?.status === "success" && issue.fetchStatus === "idle" && !issue.isInvalidated && issue.data?.issue.identityId === readingTarget.identityId && issue.data.issue.fileAssetId === readingTarget.fileAssetId;
  };
  const openReadingProgress = (issue: ComicSeriesIssue) => {
    if (!issue.fileAssetId || !session.isSuccess || session.isFetching || !detail.isSuccess || detail.isFetching || !issueDetail.isSuccess || issueDetail.isFetching || issueDetail.data.issue.identityId !== issue.identityId || issueDetail.data.issue.fileAssetId !== issue.fileAssetId || qc.getQueryState(["comics", "series", id])?.isInvalidated || qc.getQueryState(["comics", "issue", id, issue.identityId])?.isInvalidated) return;
    setReadingTarget(captureReadingTarget({ domain: "comic", identityId: issue.identityId, parentId: id, fileAssetId: issue.fileAssetId, title: `${detail.data.series.title} #${issue.issueIdentifier}` }, session.data));
  };
  const series = detail.data.series;
  // OM064: annuals, specials and one-shots sit in their own group under the main numbering
  const issueGroups = splitMainNumbering(
    sortBySize(detail.data.issues, sizeOrder, (issue) => issue.sizeBytes, (issue) => issue.identityId)
  );
  // OM069: variant covers of one issue share a row instead of looking like duplicates
  const issueRows = foldComicVariants([...issueGroups.main, ...issueGroups.extras]);
  const extrasStart = issueGroups.main.length > 0 ? (issueGroups.extras[0]?.identityId ?? null) : null;
  const wantedIssues = wanted.data?.wanted ?? [];
  const wantedIds = new Set(wantedIssues.map((issue) => issue.identityId));
  const registered = detail.data.issues.filter((issue) => issue.availability === "registered").length;
  const totalIssues = series.total_issues ?? detail.data.issues.length;

  return (
    <div className="mx-auto px-5 pb-16 md:px-6 2xl:px-4">
      <Breadcrumb items={[{ label: t("comicDetailPage.comics"), href: "/comics" }, { label: series.title }]} />
      <DetailHero
        title={series.title}
        posterUrl={series.posterUrl}
        overview={series.description}
        meta={
          <span className="text-xs text-ink-3">
            {[
              series.publisher,
              series.start_year,
              // OM070: the run state in words, with the newest issue's date
              comicSeriesStatusLabel(series.status),
              latestIssueDate(detail.data.issues)
                ? t("comicSeries.lastIssue", { date: formatDate(latestIssueDate(detail.data.issues)!) })
                : null,
              t("residual.value0_value1_files_registered_c5394f", { value0: registered, value1: totalIssues }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        }
        state={
          series.monitored === 1 ? (
            <StateChip tone="wanted">{t("comicDetailPage.monitored")}</StateChip>
          ) : (
            <StateChip tone="neutral">{t("comicDetailPage.unmonitored")}</StateChip>
          )
        }
        actions={
          <div className="flex flex-wrap gap-1.5">
            <Button
              variant="secondary"
              onClick={() => monitor.mutate(series.monitored !== 1)}
              disabled={effectsDisabled || monitor.isPending}
              title={effectsDisabled ? disabledReason : undefined}
            >
              {series.monitored === 1 ? t("comicDetailPage.stopMonitoring") : t("comicDetailPage.monitorSeries")}
            </Button>
            <Button
              onClick={() => refresh.mutate()}
              disabled={refreshDisabled || refresh.isPending}
              title={refreshDisabled ? disabledReason : undefined}
            >
              {refresh.isPending ? t("comicDetailPage.refreshing") : t("comicDetailPage.refreshMetadata")}
            </Button>
            <Link
              to="/calendar" search={{ domains: "comic" }}
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >{t("comicDetailPage.upcoming")}</Link>
          </div>
        }
      />

      {observe.data?.observe && (
        <p className="mt-4 border-l-2 border-warning bg-warning/5 px-3 py-2 text-ui text-ink-2">{t("comicDetailPage.shadowObserveIsActiveIssue")}</p>
      )}
      {notice && (
        <p role="status" className="mt-4 border-l-2 border-info bg-info/5 px-3 py-2 text-ui">
          {notice}
        </p>
      )}

      <ComicArchiveProfileSettings seriesId={series.identity_id} />
      <section className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-3">
            <h2 className="text-title font-semibold">{t("comicDetailPage.issues")}</h2>
            <span className="text-meta text-ink-3">
              {t("comicDetailPage.filesRegisteredWanted", { registered, totalIssues, size: wantedIds.size })}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <SizeSort value={sizeOrder} onChange={setSizeOrder} label={t("comicDetailPage.sortIssues")} />
            <Button
              variant="primary"
              disabled={effectsDisabled || wantedIssues.length === 0 || searchWanted.isPending}
              title={effectsDisabled ? disabledReason : wantedIssues.length === 0 ? t("comicDetailPage.noWantedIssues") : undefined}
              onClick={() => searchWanted.mutate(wantedIssues)}
            >
              {searchWanted.isPending
                ? t("comicDetailPage.searchingWanted")
                : t("residual.automatic_search_wanted_value0_2786d3", { value0: wantedIssues.length ? ` (${Math.min(25, wantedIssues.length)})` : "" })}
            </Button>
            <Button
              variant="secondary"
              disabled={effectsDisabled}
              title={effectsDisabled ? disabledReason : undefined}
              onClick={() => setIssueModalOpen(true)}
            >{t("comicDetailPage.addKnownIssue")}</Button>
          </div>
        </div>

        {wanted.isPending && (
          <p role="status" className="mb-2 text-meta text-ink-3">{t("comicDetailPage.loadingWantedStatus")}</p>
        )}
        {wanted.isError && (
          <div className="mb-2">
            <QueryErrorState error={wanted.error} onRetry={() => void wanted.refetch()} />
          </div>
        )}
        {detail.data.issues.length === 0 ? (
          <EmptyState
            title={t("comicDetailPage.noIssuesYet")}
            description={t("comicDetailPage.refreshProviderMetadataOrAdd")}
          />
        ) : (
          <>
            <div className="hidden overflow-x-auto border-t border-rule md:block">
              <table className="w-full min-w-[980px] border-collapse text-meta">
                <thead>
                  <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                    <th className="w-16 px-2 py-1.5 text-left font-medium">{t("comicDetailPage.issue")}</th>
                    <th className="px-2 py-1.5 text-left font-medium">{t("comicDetailPage.name")}</th>
                    <th className="w-32 px-2 py-1.5 text-left font-medium">{t("comicDetailPage.coverDate")}</th>
                    <th className="w-32 px-2 py-1.5 text-left font-medium">{t("comicDetailPage.type")}</th>
                    <th className="w-28 px-2 py-1.5 text-right font-medium">{t("comicDetailPage.totalSize")}</th>
                    <th className="w-32 px-2 py-1.5 text-left font-medium">{t("comicDetailPage.status")}</th>
                    <th className="w-52 px-2 py-1.5 text-right font-medium">{t("comicDetailPage.search")}</th>
                    <th className="w-20 px-2 py-1.5 text-right font-medium">{t("comicDetailPage.details")}</th>
                  </tr>
                </thead>
                <tbody>
                  {issueRows.map(({ issue, variants }) => {
                    const expanded = selectedIssue === issue.identityId;
                    const variantsOpen = openVariants.has(issue.identityId);
                    return (
                      <Fragment key={issue.identityId}>
                        {issue.identityId === extrasStart && (
                          <tr className="border-b border-rule bg-raised/60">
                            <th colSpan={8} scope="colgroup" className="px-2 py-1.5 text-left text-meta font-semibold text-ink-2">
                              {t("comicDetailPage.extrasGroup", { count: issueGroups.extras.length })}
                            </th>
                          </tr>
                        )}
                        <tr className="border-b border-rule align-middle hover:bg-interactive/30">
                          <td className="px-2 py-1.5 text-meta text-ink-2">#{issue.issueIdentifier}</td>
                          <td className="min-w-0 px-2 py-1.5">
                            <button
                              type="button"
                              aria-expanded={expanded}
                              onClick={() => setSelectedIssue(expanded ? null : issue.identityId)}
                              className="max-w-full truncate text-left font-medium text-ink hover:text-accent"
                            >
                              {issue.title ?? `${series.title} #${issue.issueIdentifier}`}
                            </button>
                            {variants.length > 0 && (
                              <Button
                                variant="ghost"
                                className="ml-1 px-2 text-meta"
                                aria-expanded={variantsOpen}
                                onClick={() => toggleVariants(issue.identityId)}
                              >
                                {t("comicVariants.count", { count: variants.length })}
                              </Button>
                            )}
                          </td>
                          <td className="px-2 py-1.5 text-meta text-ink-3">{issue.coverDate ?? "—"}</td>
                          <td className="px-2 py-1.5 text-meta text-ink-2">
                            <span>
                              {issue.issueKind} · {issue.editionType}
                            </span>
                            <IssueFileFacts issue={issue} />
                          </td>
                          <td className="px-2 py-1.5 text-right text-meta text-ink-2">
                            {typeof issue.sizeBytes === "number" && Number.isFinite(issue.sizeBytes) && issue.sizeBytes >= 0 ? formatBytes(issue.sizeBytes) : t("comicDetailPage.unknown")}
                          </td>
                          <td className="px-2 py-1.5">{issueState(issue, wantedIds)}</td>
                          <td className="px-2 py-1 text-right">
                            {issue.availability === "recorded-missing" && !issue.wanted ? (
                              <span className="text-meta text-ink-2">{t("comicDetailPage.reviewMissingFileBeforeSearch")}</span>
                            ) : (
                              <MediaSearchActions
                                compact
                                resourceRef={`comic-issue:${issue.identityId}`}
                                label={issue.title ?? `${series.title} #${issue.issueIdentifier}`}
                              />
                            )}
                          </td>
                          <td className="px-2 py-1 text-right">
                            <Button
                              variant="ghost"
                              aria-expanded={expanded}
                              onClick={() => setSelectedIssue(expanded ? null : issue.identityId)}
                            >
                              {expanded ? t("comicDetailPage.hide") : t("comicDetailPage.open")}
                            </Button>
                          </td>
                        </tr>
                        {variantsOpen && variants.length > 0 && (
                          <tr className="border-b border-rule">
                            <td colSpan={8} className="px-4 py-3">
                              <ComicVariantList variants={variants} seriesTitle={series.title} />
                            </td>
                          </tr>
                        )}
                        {expanded && (
                          <tr className="border-b border-rule bg-deep/35">
                            <td colSpan={8} className="px-4 py-4">
                              <IssueEvidence
                                query={issueDetail}
                                headingRef={issueHeading}
                                seriesTitle={series.title}
                              />
                              <WhyPanel resourceRef={`comic-issue:${issue.identityId}`} />
                              <ComicInfoCheck issueId={issue.identityId} hasFile={Boolean(issue.fileAssetId)} />
                              <ComicCreatorCredits issueId={issue.identityId} />
                              {issue.fileAssetId && <Button variant="ghost" disabled={!detail.isSuccess || detail.isFetching || !session.isSuccess || session.isFetching || !issueDetail.isSuccess || issueDetail.isFetching || issueDetail.data.issue.fileAssetId !== issue.fileAssetId} onClick={() => openReadingProgress(issue)}>{t("readingProgress.open")}</Button>}
                              {issue.fileAssetId && (
                                <LibraryDeletion
                                  kind="comic-issue"
                                  identityId={issue.identityId}
                                  title={`${series.title} #${issue.issueIdentifier}`}
                                  invalidateKey={["comics", "series", id]}
                                  label={t("comicDetailPage.deleteFile")}
                                />
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="divide-y divide-rule border-y border-rule md:hidden">
              {issueRows.map(({ issue, variants }) => {
                const expanded = selectedIssue === issue.identityId;
                const variantsOpen = openVariants.has(issue.identityId);
                return (
                  <div key={issue.identityId} className="py-3">
                    {issue.identityId === extrasStart && (
                      <p className="mb-2 text-meta font-semibold text-ink-2">
                        {t("comicDetailPage.extrasGroup", { count: issueGroups.extras.length })}
                      </p>
                    )}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-meta text-ink-3">#{issue.issueIdentifier} ·{" "}
                          {issue.coverDate ?? t("comicDetailPage.dateUnknown")}</p>
                        <button
                          type="button"
                          onClick={() => setSelectedIssue(expanded ? null : issue.identityId)}
                          className="mt-0.5 block max-w-full truncate text-left text-ui font-medium hover:text-accent"
                        >
                          {issue.title ?? `${series.title} #${issue.issueIdentifier}`}
                        </button>
                        <IssueFileFacts issue={issue} />
                        <p data-field="size" className="mt-1 text-meta text-ink-2">
                          {typeof issue.sizeBytes === "number" && Number.isFinite(issue.sizeBytes) && issue.sizeBytes >= 0 ? formatBytes(issue.sizeBytes) : t("comicDetailPage.unknown")}
                        </p>
                      </div>
                      {issueState(issue, wantedIds)}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {issue.availability === "recorded-missing" && !issue.wanted ? (
                        <span className="text-meta text-ink-2">{t("comicDetailPage.reviewMissingFileBeforeSearch")}</span>
                      ) : (
                        <MediaSearchActions
                          compact
                          resourceRef={`comic-issue:${issue.identityId}`}
                          label={issue.title ?? `${series.title} #${issue.issueIdentifier}`}
                        />
                      )}
                      <Button variant="ghost" onClick={() => setSelectedIssue(expanded ? null : issue.identityId)}>
                        {expanded ? t("comicDetailPage.hideDetails") : t("comicDetailPage.details")}
                      </Button>
                      {variants.length > 0 && (
                        <Button variant="ghost" aria-expanded={variantsOpen} onClick={() => toggleVariants(issue.identityId)}>
                          {t("comicVariants.count", { count: variants.length })}
                        </Button>
                      )}
                    </div>
                    {variantsOpen && variants.length > 0 && (
                      <div className="mt-2"><ComicVariantList variants={variants} seriesTitle={series.title} /></div>
                    )}
                    {expanded && (
                      <div className="mt-3 border-t border-rule pt-3">
                        <IssueEvidence query={issueDetail} headingRef={issueHeading} seriesTitle={series.title} />
                        <WhyPanel resourceRef={`comic-issue:${issue.identityId}`} />
                        <ComicInfoCheck issueId={issue.identityId} hasFile={Boolean(issue.fileAssetId)} />
                              <ComicCreatorCredits issueId={issue.identityId} />
                              {issue.fileAssetId && <Button variant="ghost" disabled={!detail.isSuccess || detail.isFetching || !session.isSuccess || session.isFetching || !issueDetail.isSuccess || issueDetail.isFetching || issueDetail.data.issue.fileAssetId !== issue.fileAssetId} onClick={() => openReadingProgress(issue)}>{t("readingProgress.open")}</Button>}
                        {issue.fileAssetId && (
                          <LibraryDeletion
                            kind="comic-issue"
                            identityId={issue.identityId}
                            title={`${series.title} #${issue.issueIdentifier}`}
                            invalidateKey={["comics", "series", id]}
                            label={t("comicDetailPage.deleteFile")}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      <WorkspaceDialog
        open={issueModalOpen}
        onClose={() => setIssueModalOpen(false)}
        title={t("comicDetailPage.addKnownIssue2")}
        description={t("comicDetailPage.useThisOnlyWhenProvider")}
        width="lg"
      >
            <ComicKnownIssues
              seriesId={id}
              effectsDisabled={effectsDisabled}
              disabledReason={disabledReason}
              onAdded={(message) => {
                setIssueModalOpen(false);
                setNotice(message);
              }}
            />
            <form
              ref={issueForm}
              aria-label={t("comicKnownIssues.manualHeading")}
              className="grid gap-3"
              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                if (effectsDisabled || addIssue.isPending) return;
                const data = new FormData(event.currentTarget);
                const issueIdentifier = String(data.get("issueIdentifier") ?? "").trim();
                const issueTitle = String(data.get("title") ?? "").trim();
                const coverDate = String(data.get("coverDate") ?? "").trim();
                if (!issueIdentifier) return;
                addIssue.mutate({
                  issueIdentifier,
                  ...(issueTitle ? { title: issueTitle } : {}),
                  ...(coverDate ? { coverDate } : {}),
                });
              }}
            >
              <label className="grid gap-1 text-meta text-ink-2">{t("comicDetailPage.issueIdentifier")}<TextInput name="issueIdentifier" autoFocus={autoFocusWithFinePointer()} placeholder={t("comicDetailPage.115Annual2")} required />
              </label>
              <label className="grid gap-1 text-meta text-ink-2">{t("comicDetailPage.title")}<TextInput name="title" placeholder={t("comicDetailPage.optionalTitle")} />
              </label>
              <label className="grid gap-1 text-meta text-ink-2">{t("comicDetailPage.coverDate")}<TextInput name="coverDate" type="date" />
              </label>
              <div className="flex justify-end gap-2 border-t border-rule pt-3">
                <Button variant="ghost" onClick={() => setIssueModalOpen(false)}>{t("comicDetailPage.cancel")}</Button>
                <Button type="submit" variant="primary" disabled={effectsDisabled || addIssue.isPending}>
                  {addIssue.isPending ? t("comicDetailPage.adding") : t("comicDetailPage.addIssue")}
                </Button>
              </div>
            </form>
      </WorkspaceDialog>
      <ReadingProgressDialog target={readingTarget} readReady={session.isSuccess && !session.isFetching && readingSourceCurrent()} isSourceCurrent={readingSourceCurrent} onClose={() => setReadingTarget(null)} />
      <RelatedMedia resourceRef={`comic:${id}`} />
    </div>
  );
}

function IssueEvidence({
  query,
  headingRef,
  seriesTitle,
}: {
  query: ReturnType<typeof useQuery<{ issue: ComicIssueDetail }>>;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  seriesTitle: string;
}) {
  if (query.isPending) return (
      <p role="status" className="text-sm text-ink-3">{t("comicDetailPage.loadingIssueDetails")}</p>
    );
  if (query.isError) return <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const issue = query.data?.issue;
  if (!issue) return null;
  return (
    <div>
      <h3 ref={headingRef} tabIndex={-1} className="text-body font-semibold outline-none">
        {issue.title ?? `${seriesTitle} #${issue.issueIdentifier}`}
      </h3>
      <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-meta">
        <dt className="text-ink-3">{t("comicDetailPage.issue")}</dt><dd>#{issue.issueIdentifier}</dd>
        <dt className="text-ink-3">{t("comicDetailPage.coverDate")}</dt><dd>{issue.coverDate ?? t("comicDetailPage.notRecorded")}</dd>
        <dt className="text-ink-3">{t("comicDetailPage.typeEdition")}</dt><dd>{issue.issueKind} · {issue.editionType}</dd>
        <dt className="text-ink-3">{t("comicDetailPage.fileState")}</dt>
        <dd>{issue.availability === "recorded-missing" ? t("comicDetailPage.recordedAsMissing") : issue.availability === "registered" ? t("comicDetailPage.fileRegistered2") : t("comicDetailPage.noRegisteredFile")}</dd>
        {issue.file && (
          <>
            <dt className="text-ink-3">{t("comicDetailPage.path")}</dt><dd className="break-all font-mono">{issue.file.path}</dd>
            <dt className="text-ink-3">{t("comicDetailPage.recordedSize")}</dt>
            <dd>{typeof issue.file.sizeBytes === "number" && Number.isFinite(issue.file.sizeBytes) && issue.file.sizeBytes >= 0 ? formatBytes(issue.file.sizeBytes) : t("comicDetailPage.unknown")}</dd>
            <dt className="text-ink-3">{t("comicDetailPage.verified")}</dt><dd>{issue.file.verifiedAt ? formatDateTime(issue.file.verifiedAt) : t("comicDetailPage.notRecorded")}</dd>
            {issue.file.missingSince && (
              <><dt className="text-ink-3">{t("comicDetailPage.missingSince")}</dt><dd>{formatDateTime(issue.file.missingSince)}</dd></>
            )}
          </>
        )}
      </dl>
      <p className="mt-2 text-meta text-ink-3">{t("comicDetailPage.storedLibraryEvidenceOnlyOpening")}</p>
    </div>
  );
}
