import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { API_V1 } from "@mediarr/contracts";
import { canOperate, isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionResponse } from "@mediarr/contracts";
import { useVideoComparison } from "../components/useVideoComparison.js";
import { useManualVideoAcquire } from "../components/useManualVideoAcquire.js";
import { VideoCandidateComparison, VideoComparisonWarnings } from "../components/VideoCandidateComparison.js";
import { isVideoSearchRef, refusalReasons, type ManualVideoIntent } from "../lib/manual-video-acquire.js";
import { videoComparisonEligibility, type VideoSearchTicket } from "../lib/video-candidate-comparison.js";
import { ApiRequestError, api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import {
  Button,
  DiagnosticBanner,
  EmptyState,
  FormField,
  PageHeader,
  Panel,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { CandidateRow, candidateAgeMs, type Candidate } from "../components/CandidateRow.js";
import { scoreBarScale, validScoreThreshold, type ScoreThreshold } from "../lib/score-threshold-bar.js";
import { ResourcePicker } from "../components/ResourcePicker.js";
import { ExplorerSoulseekSource } from "../components/ExplorerSoulseekSource.js";
import { compareSizes } from "../lib/size-sort.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { BOOK_FORMATS } from "../lib/book-format-policy.js";
import { groupBookReleases } from "../lib/book-release-groups.js";
import { hasSupportedBookFormat, isBookSearchTarget } from "../lib/resource-search.js";
import { useReplaceUrl } from "../lib/replace-url.js";
import { WaitingChoices } from "../components/HeldGrabs.js";
import { confirmAction } from "../components/ConfirmHost.js";
import { PackContentsLine } from "../components/PackContentsLine.js";
import { isAbridgedClaim, isPackClaim, type PackCoverage, type PackParsedClaims } from "../lib/pack-contents.js";

type CandidateFilter = "all" | "accepted" | "rejected";
type CandidateSort = "policy" | "seeders" | "age" | "size" | "size-asc" | "title";
type IndexerState = "running" | "complete" | "failed" | "skipped";
interface IndexerProgress {
  id: string;
  name: string;
  state: IndexerState;
  detail: string;
}
interface EvaluatedEvent {
  attemptId: string;
  snapshotId: string;
  configFingerprint: string;
  fromCache: boolean;
  candidates: Candidate[];
  winnerGroupKey: string | null;
  reviewId?: unknown;
  /** VI002: the profile thresholds the decision was made against */
  scoreThreshold?: ScoreThreshold | undefined;
}

type CurrentEvaluation = Omit<EvaluatedEvent, "candidates" | "reviewId"> & {
  reviewId: string | null;
  resourceRef: string;
  representationTag: string;
};

function validatedReviewId(value: unknown): string | null {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null;
}

export function canAcquireReviewedAudio(state: {
  reviewId: unknown;
  role: string | null | undefined;
  sessionReady: boolean;
  modeReady: boolean;
  observe: boolean | null;
}): boolean {
  return (
    !!validatedReviewId(state.reviewId) &&
    state.role === "admin" &&
    state.sessionReady &&
    state.modeReady &&
    state.observe === false
  );
}

export function isCurrentSearchSource<T>(source: T, currentSource: T | null): boolean {
  return source === currentSource;
}

export function audioReviewIdForCurrentScope(
  reviewId: unknown,
  evaluationResourceRef: string,
  evaluationRepresentationTag: string,
  activeResourceRef: string,
  selectedResourceRef: string,
  selectedRepresentationTag: string
): string | null {
  if (
    evaluationResourceRef !== activeResourceRef ||
    evaluationResourceRef !== selectedResourceRef ||
    evaluationRepresentationTag !== selectedRepresentationTag
  )
    return null;
  return validatedReviewId(reviewId);
}

export function clearAudioReviewReceipt<T extends { reviewId: string | null }>(
  evaluation: T | null
): T | null {
  return evaluation ? { ...evaluation, reviewId: null } : null;
}

/** Music albums are acquired from Soulseek peers, not indexers; the Explorer shows that source. */
export function isSoulseekTarget(resourceRef: string): boolean {
  return resourceRef.startsWith("album:");
}

function initialResourceRef(): string {
  return new URLSearchParams(window.location.search).get("resourceRef")?.trim() ?? "";
}

function progressTone(state: IndexerState): "success" | "danger" | "warning" | "info" {
  if (state === "complete") return "success";
  if (state === "failed") return "danger";
  if (state === "skipped") return "warning";
  return "info";
}

function compareCandidates(sort: CandidateSort): (a: Candidate, b: Candidate) => number {
  if (sort === "seeders") return (a, b) => (b.seeders ?? -1) - (a.seeders ?? -1);
  if (sort === "age") return (a, b) => candidateAgeMs(a) - candidateAgeMs(b);
  if (sort === "size" || sort === "size-asc")
    return (a, b) =>
      compareSizes(a.sizeBytes, b.sizeBytes, sort === "size" ? "desc" : "asc") ||
      a.title.localeCompare(b.title) ||
      a.groupKey.localeCompare(b.groupKey);
  if (sort === "title") return (a, b) => a.title.localeCompare(b.title);
  return (a, b) => {
    for (let index = 0; index < Math.max(a.scoreTuple.length, b.scoreTuple.length); index += 1) {
      const difference = (b.scoreTuple[index] ?? 0) - (a.scoreTuple[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return a.title.localeCompare(b.title);
  };
}

export function ExplorerPage() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  const initialIdentity = useRef<string | null>(null), switched = useRef(false);
  const identity = scope && role ? JSON.stringify([...scope, role]) : null;
  if (identity !== null && initialIdentity.current === null) initialIdentity.current = identity;
  if (initialIdentity.current !== null && identity !== initialIdentity.current) switched.current = true;
  if (!scope || !role) return <div className="mx-auto max-w-7xl px-5 pb-16"><h1 className="text-title">{t("explorer.title")}</h1><p role={session.isError ? "alert" : "status"}>{t(session.isError ? "videoCompare.sessionError" : "videoCompare.loading")}</p>{session.isError && <Button onClick={() => void session.refetch()}>{t("videoCompare.retry")}</Button>}</div>;
  return <ScopedExplorerPage key={identity} scope={scope} role={role} autoSearch={!switched.current} />;
}
function ScopedExplorerPage({ scope, role, autoSearch }: { scope: readonly [string, boolean]; role: string; autoSearch: boolean }) {
  const session = useSession(), qc = useQueryClient();
  const runtimeMode = useRuntimeMode();
  const observeQuery = useObserveMode();
  const initialRef = useRef(autoSearch ? initialResourceRef() : "");
  const initialTagRef = useRef(
    (autoSearch ? new URLSearchParams(window.location.search).get("representationTag")?.trim() : "") ?? ""
  );
  const autoStarted = useRef(false);
  const replaceUrl = useReplaceUrl();
  const sourceRef = useRef<EventSource | null>(null);
  const [resourceRef, setResourceRef] = useState(initialRef.current);
  const resourceInputRef = useRef(initialRef.current);
  /** the human label of a title picked in the picker — shown next to the technical reference */
  const [pickedLabel, setPickedLabel] = useState<string | null>(
    () => autoSearch ? new URLSearchParams(window.location.search).get("title")?.slice(0, 300) ?? null : null
  );
  /**
   * The representation being searched for — a movie/series quality slot, or a Book's FORMAT. Books
   * require it: an acquisition with no stated format has no definable success condition, so the
   * server refuses to resolve the target without one.
   */
  const [representationTag, setRepresentationTag] = useState(
    () => (autoSearch ? new URLSearchParams(window.location.search).get("representationTag")?.trim() : "") ?? ""
  );
  const representationInputRef = useRef(representationTag);
  const [activeResourceRef, setActiveResourceRef] = useState("");
  /** Bumped per search so a repeated Soulseek search for the same album reloads its source. */
  const [searchRun, setSearchRun] = useState(0);
  const [running, setRunning] = useState(false);
  const [fresh, setFresh] = useState(true);
  const [progress, setProgress] = useState<IndexerProgress[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [evaluation, setEvaluation] = useState<CurrentEvaluation | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [filter, setFilter] = useState<CandidateFilter>("all");
  const [protocol, setProtocol] = useState<"all" | Candidate["protocol"]>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<CandidateSort>("policy");
  // OM050: audiobook searches can hide releases whose title calls itself abridged
  const [hideAbridged, setHideAbridged] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [acquiring, setAcquiring] = useState<string | null>(null);
  const observe = observeQuery.data?.observe ?? null;
  const [actionMessage, setActionMessage] = useState<{
    tone: "success" | "danger" | "warning";
    text: string;
  } | null>(null);

  // The representation tag is passed in explicitly rather than closed over: an empty-deps
  // useCallback would freeze the mount-time tag, silently dropping whatever the user typed into the
  // Representation field (and making book-format searches — which REQUIRE a tag — unstartable).
  const startSearch = useCallback((target: string, forceFresh: boolean, tag: string) => {
    const normalized = target.trim();
    if (!normalized) return;
    resourceInputRef.current = normalized;
    representationInputRef.current = tag.trim();
    sourceRef.current?.close();
    setActiveResourceRef(normalized);
    setSearchRun((run) => run + 1);
    setCandidates([]);
    setEvaluation(null);
    setProgress([]);
    setError(null);
    setActionMessage(null);
    setExpanded(null);
    if (isSoulseekTarget(normalized)) {
      setRunning(false);
      return;
    }
    setRunning(true);
    const params = new URLSearchParams({ resourceRef: normalized, fresh: String(forceFresh) });
    if (tag.trim()) params.set("representationTag", tag.trim());
    const source = new EventSource(`${API_V1}/search/interactive/stream?${params.toString()}`);
    sourceRef.current = source;
    const currentSearch = () => isCurrentSearchSource(source, sourceRef.current) && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === role;
    let terminal = false;
    source.addEventListener("planned", (event) => {
      if (!currentSearch()) return;
      const data = JSON.parse((event as MessageEvent).data) as {
        plan: {
          indexerId: string;
          indexerName: string;
          queryCount: number;
          strategies: string[];
          skipped: { reason: string } | null;
        }[];
      };
      setProgress(
        data.plan.map((item) => ({
          id: item.indexerId,
          name: item.indexerName,
          state: item.skipped ? "skipped" : "running",
          detail: item.skipped?.reason ?? t("residual.value0_value1_queries_326f9e", { value0: item.queryCount, value1: item.strategies.join("/") }),
        }))
      );
    });
    source.addEventListener("indexer-done", (event) => {
      if (!currentSearch()) return;
      const data = JSON.parse((event as MessageEvent).data) as {
        indexerId: string;
        resultCount: number;
        durationMs: number;
        strategy: string;
      };
      setProgress((items) =>
        items.map((item) =>
          item.id === data.indexerId
            ? {
                ...item,
                state: "complete",
                detail: t("residual.value0_results_value1_ms_value2_4d6e2e", { value0: data.resultCount, value1: data.durationMs, value2: data.strategy }),
              }
            : item
        )
      );
    });
    source.addEventListener("indexer-failed", (event) => {
      if (!currentSearch()) return;
      const data = JSON.parse((event as MessageEvent).data) as {
        indexerId: string;
        error: string;
        durationMs: number;
      };
      setProgress((items) =>
        items.map((item) =>
          item.id === data.indexerId
            ? { ...item, state: "failed", detail: `${data.error} · ${data.durationMs}ms` }
            : item
        )
      );
    });
    source.addEventListener("evaluated", (event) => {
      if (!currentSearch()) return;
      const data = JSON.parse((event as MessageEvent).data) as EvaluatedEvent;
      terminal = true;
      setCandidates(data.candidates);
      setEvaluation({
        attemptId: data.attemptId,
        snapshotId: data.snapshotId,
        configFingerprint: data.configFingerprint,
        fromCache: data.fromCache,
        winnerGroupKey: data.winnerGroupKey,
        scoreThreshold: validScoreThreshold(data.scoreThreshold),
        reviewId: audioReviewIdForCurrentScope(
          data.reviewId,
          normalized,
          tag.trim(),
          normalized,
          resourceInputRef.current,
          representationInputRef.current
        ),
        resourceRef: normalized,
        representationTag: tag.trim(),
      });
      setRunning(false);
      source.close();
    });
    source.addEventListener("failed", (event) => {
      if (!currentSearch()) return;
      terminal = true;
      setEvaluation(null);
      setError(JSON.parse((event as MessageEvent).data) as { code: string; message: string });
      setRunning(false);
      source.close();
    });
    source.onerror = () => {
      if (!currentSearch()) return;
      if (!terminal) {
        setError({
          code: "SEARCH_STREAM",
          message: t("explorerPage.theSearchStreamEndedBefore"),
        });
        setEvaluation(null);
      }
      setRunning(false);
      source.close();
    };
  }, []);

  useEffect(() => {
    if (autoSearch && initialRef.current && !autoStarted.current) {
      autoStarted.current = true;
      startSearch(initialRef.current, true, initialTagRef.current);
    }
    return () => {
      sourceRef.current?.close();
      // Audit W16: StrictMode (and any remount) runs cleanup between two mounts. The closed stream
      // can never finish, so the next mount must start the deep-linked search again instead of
      // leaving the page "running" forever behind a one-shot guard.
      autoStarted.current = false;
    };
  }, [startSearch]);

  const audiobookTarget = activeResourceRef.startsWith("audiobook-edition:");
  const abridgedHidden = audiobookTarget && hideAbridged;
  const hiddenAbridgedCount = abridgedHidden
    ? candidates.filter((candidate) => isAbridgedClaim(candidate.title)).length
    : 0;
  // FS075: the library's episodes for this series, read only once a pack is in the results
  const seriesTarget = /^(season|episode):/.test(activeResourceRef);
  const hasPack =
    seriesTarget && candidates.some((candidate) => isPackClaim(candidate.parsed as PackParsedClaims));
  const packCoverage = useQuery({
    queryKey: ["pack-coverage", activeResourceRef],
    queryFn: ({ signal }) =>
      api<PackCoverage>(`/series/pack-coverage?resourceRef=${encodeURIComponent(activeResourceRef)}`, {
        signal,
      }),
    enabled: hasPack,
    staleTime: 30_000,
  });
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return candidates
      .filter((candidate) => !abridgedHidden || !isAbridgedClaim(candidate.title))
      .filter(
        (candidate) =>
          filter === "all" || (filter === "accepted" ? candidate.accepted : !candidate.accepted)
      )
      .filter((candidate) => protocol === "all" || (candidate.protocol ?? "unknown") === protocol)
      .filter(
        (candidate) =>
          !needle ||
          candidate.title.toLowerCase().includes(needle) ||
          candidate.indexers.some((name) => name.toLowerCase().includes(needle))
      )
      .sort(compareCandidates(sort))
      .slice(0, 200);
  }, [abridgedHidden, candidates, filter, protocol, query, sort]);
  const bookResults = isBookSearchTarget(activeResourceRef);
  const visibleGroups = bookResults
    ? groupBookReleases(visible, evaluation?.representationTag ?? "")
    : [{ format: null, desired: false, candidates: visible }];
  // VI002: one score scale for every candidate in the list, so the bars compare
  const scoreScale = useMemo(
    () => scoreBarScale(candidates.map((candidate) => candidate.formatScore), evaluation?.scoreThreshold),
    [candidates, evaluation?.scoreThreshold]
  );

  const load = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const normalized = resourceRef.trim();
    if (!normalized || !hasSupportedBookFormat(normalized, representationTag)) return;
    replaceUrl(
      `${window.location.pathname}?${new URLSearchParams(
        representationTag.trim()
          ? { resourceRef: normalized, representationTag: representationTag.trim() }
          : { resourceRef: normalized }
      )}`
    );
    startSearch(normalized, fresh, representationTag);
  };
  const copyTitle = async (title: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(title);
      setActionMessage({ tone: "success", text: t("explorerPage.releaseTitleCopied") });
    } catch {
      setActionMessage({
        tone: "warning",
        text: t("explorerPage.clipboardAccessWasDeniedSelect"),
      });
    }
  };
  const exactVideoEvaluation = evaluation !== null && !running && isVideoSearchRef(evaluation.resourceRef) && evaluation.resourceRef === activeResourceRef && evaluation.resourceRef === resourceRef.trim() && evaluation.representationTag === representationTag.trim();
  const videoTicket: VideoSearchTicket | null = exactVideoEvaluation && evaluation ? { resourceRef: evaluation.resourceRef, representationTag: evaluation.representationTag, attemptId: evaluation.attemptId, snapshotId: evaluation.snapshotId, configFingerprint: evaluation.configFingerprint } : null;
  const comparison = useVideoComparison(videoTicket, scope, role);
  const baseline = videoTicket && comparison.isSuccess && !comparison.isFetching ? comparison.data : null;
  const videoAllowed = session.isSuccess && canOperate(role) && observeQuery.mutationsAllowed && runtimeMode.normal && exactVideoEvaluation;
  const pilotStatus = useQuery({
    queryKey: ["captain-pilot", scope[0], activeResourceRef, representationTag],
    enabled: observe === true && role === "admin" && exactVideoEvaluation && representationTag === "default",
    queryFn: ({ signal }) => api<{ available: boolean }>(
      `/search/captain-pilot?${new URLSearchParams({ resourceRef: activeResourceRef, slot: representationTag })}`,
      { signal }
    ),
    refetchInterval: 5_000,
  });
  const pilotAvailable = pilotStatus.isSuccess && pilotStatus.data.available && observe === true &&
    role === "admin" && exactVideoEvaluation && representationTag === "default";
  const videoIntentFor = (groupKey: string): ManualVideoIntent | null => {
    if (!videoTicket || !baseline) return null;
    const eligibility = videoComparisonEligibility(baseline, groupKey);
    if (eligibility.lane === "blocked") return null;
    return { ...videoTicket, actor: scope[0], adult: scope[1], role, groupKey, comparisonFingerprint: eligibility.review?.fingerprint ?? null, legacyPack: eligibility.lane === "pack" };
  };
  const manualVideo = useManualVideoAcquire(scope[0], { identity: JSON.stringify([videoTicket, baseline?.fingerprint, baseline?.state]), intentFor: videoIntentFor, allowed: videoAllowed, accepted: groupKey => candidates.some(candidate => candidate.groupKey === groupKey && candidate.accepted && !candidate.pending && candidate.rejections.length === 0), refusal: groupKey => { const found = candidates.find(candidate => candidate.groupKey === groupKey); return found ? refusalReasons(found) : null; } });
  const invalidateEditedEvaluation = () => {
    if (!isVideoSearchRef(activeResourceRef)) { setEvaluation(clearAudioReviewReceipt); return; }
    sourceRef.current?.close(); sourceRef.current = null; setRunning(false); setEvaluation(null); setCandidates([]); setProgress([]); setExpanded(null); setActionMessage(null);
  };
  const acquire = async (candidate: Candidate): Promise<void> => {
    if (isVideoSearchRef(activeResourceRef) && !pilotAvailable) { await manualVideo.acquire(candidate.groupKey, candidate.title, baseline ? <VideoComparisonWarnings baseline={baseline} /> : <p>{t("videoCompare.unknown")}</p>); return; }
    const isAudio = activeResourceRef.startsWith("audiobook-edition:");
    const reviewId = currentAudioReviewId();
    if (
      !evaluation ||
      !candidate.accepted ||
      (pilotAvailable && (candidate.protocol !== "torrent" || candidate.pending || candidate.rejections.length > 0)) ||
      (isAudio && !audioAcquisitionReady()) ||
      !(await confirmAction(t(pilotAvailable ? "explorerPage.acquirePilot" : "explorerPage.acquire", { title: candidate.title })))
    )
      return;
    setAcquiring(candidate.groupKey);
    setActionMessage(null);
    try {
      const result = await api<{ grabId: string }>(pilotAvailable ? "/migration/takeover/acquire-candidate" : "/search/acquire-candidate", {
        method: "POST",
        body: JSON.stringify({
          resourceRef: activeResourceRef,
          groupKey: candidate.groupKey,
          attemptId: evaluation.attemptId,
          ...(isAudio && reviewId ? { reviewId } : {}),
        }),
      });
      setActionMessage({
        tone: "success",
        text: t("explorerPage.acquisitionAcceptedGrab", { slice: result.grabId.slice(0, 8) }),
      });
    } catch (requestError) {
      if (requestError instanceof ApiRequestError && requestError.apiError.code === "EFFECT_DENIED")
        setActionMessage({
          tone: "warning",
          text: t("explorerPage.acquisitionIsDeniedWhileShadow"),
        });
      else if (
        requestError instanceof ApiRequestError &&
        requestError.apiError.code === "FORBIDDEN"
      )
        setActionMessage({
          tone: "danger",
          text: t("explorerPage.yourAccountDoesNotHave"),
        });
      else if (requestError instanceof ApiRequestError)
        setActionMessage({ tone: "danger", text: requestError.message });
      else setActionMessage({ tone: "danger", text: t("explorerPage.theAcquisitionRequestFailed") });
    } finally {
      if (isAudio) setEvaluation(clearAudioReviewReceipt);
      setAcquiring(null);
    }
  };

  const currentAudioReviewId = (): string | null => {
    return evaluation
      ? audioReviewIdForCurrentScope(
          evaluation.reviewId,
          evaluation.resourceRef,
          evaluation.representationTag,
          activeResourceRef,
          resourceInputRef.current,
          representationInputRef.current
        )
      : null;
  };
  const audioAcquisitionReady = (): boolean =>
    canAcquireReviewedAudio({
      reviewId: currentAudioReviewId(),
      role: session.data?.user.role,
      sessionReady: session.isSuccess && !session.isFetching,
      modeReady: observeQuery.isSuccess && !observeQuery.isStale,
      observe,
    });

  const acceptedCount = candidates.filter((candidate) => candidate.accepted).length;
  const failedIndexers = progress.filter((item) => item.state === "failed").length;
  return (
    <div className="mx-auto max-w-7xl px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("explorerPage.federatedSearchDecisionEngine")}
        title={t("explorer.title")}
        subtitle={t("explorerPage.inspectRealIndexerCandidatesAgainst")}
      />
      <WaitingChoices />
      <Panel
        title={t("explorerPage.searchTarget")}
        description={t("explorerPage.reviewReleasesFromYourConfigured")}
      >
        <form
          className="grid gap-4 md:grid-cols-[minmax(18rem,1fr)_auto_auto] md:items-end"
          onSubmit={load}
        >
          <div className="grid gap-3">
            <FormField label={t("picker.label")} htmlFor="explorer-picker" hint={t("explorerPage.pickerHint")}>
              <ResourcePicker
                id="explorer-picker"
                includeAlbums
                includeBooks
                onPick={(picked) => {
                  resourceInputRef.current = picked.resourceRef;
                  setResourceRef(picked.resourceRef);
                  setPickedLabel(picked.label);
                  // A Book selection requires a format choice; a Book format is not a video slot.
                  if (picked.domain === "book" || isBookSearchTarget(resourceRef)) {
                    representationInputRef.current = "";
                    setRepresentationTag("");
                  }
                  invalidateEditedEvaluation();
                }}
                disabled={running}
              />
            </FormField>
            {pickedLabel && (
              <p className="text-sm font-medium text-ink">{t("explorerPage.searching", { pickedLabel })}</p>
            )}
            <details>
              <summary className="cursor-pointer text-xs text-ink-2">{t("explorerPage.advancedTargetReference")}</summary>
              <FormField
                label={t("explorerPage.resourceReference")}
                htmlFor="explorer-resource"
                hint={
                  pickedLabel
                    ? `${t("picker.picked")} ${pickedLabel}`
                    : t("explorerPage.filledInByTheTitle")
                }
              >
                <TextInput
                  id="explorer-resource"
                  value={resourceRef}
                  onChange={(event) => {
                    resourceInputRef.current = event.target.value;
                    setResourceRef(event.target.value);
                    setPickedLabel(null);
                    invalidateEditedEvaluation();
                  }}
                  placeholder="movie:identity-id"
                  autoComplete="off"
                />
              </FormField>
            </details>
          </div>
          <FormField
            label={isBookSearchTarget(resourceRef) ? t("explorer.bookFormat") : t("explorerPage.representation")}
            htmlFor="explorer-representation"
            hint={t(isBookSearchTarget(resourceRef) ? "explorerPage.bookFormatHint" : "explorerPage.qualitySlotForVideoOr")}
          >
            {isBookSearchTarget(resourceRef) ? (
              <SelectInput
                id="explorer-representation"
                value={representationTag}
                disabled={running}
                required
                onChange={event => {
                  representationInputRef.current = event.target.value;
                  setRepresentationTag(event.target.value);
                  invalidateEditedEvaluation();
                }}
              >
                <option value="">{t("explorer.chooseBookFormat")}</option>
                {BOOK_FORMATS.map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}
              </SelectInput>
            ) : (
            <TextInput
              id="explorer-representation"
              value={representationTag}
              onChange={(event) => {
                representationInputRef.current = event.target.value;
                setRepresentationTag(event.target.value);
                invalidateEditedEvaluation();
              }}
              placeholder={t("explorerPage.optionalEG2160pOr")}
              autoComplete="off"
            />
            )}
          </FormField>
          <Toggle
            id="explorer-fresh"
            label={t("explorerPage.freshIndexerSearch")}
            checked={fresh}
            onChange={setFresh}
            disabled={running}
          />
          <Button type="submit" variant="primary" disabled={running || !resourceRef.trim() || !hasSupportedBookFormat(resourceRef, representationTag)}>
            {running ? t("explorer.streaming") : t("explorer.search")}
          </Button>
        </form>
      </Panel>
      {error ? (
        <div className="mt-5">
          <DiagnosticBanner code={error.code} title={t("explorerPage.interactiveSearchFailed")}>
            {error.message}
          </DiagnosticBanner>
        </div>
      ) : null}
      {observe ? (
        <div
          className="mt-5 border-l-4 border-warning bg-warning/10 px-4 py-3 text-ui text-ink-2"
          role="status"
        >{t("explorerPage.shadowObserveIsActiveCandidate")}</div>
      ) : null}
      {actionMessage ? (
        <div
          className={`mt-5 border-l-4 px-4 py-3 text-ui ${actionMessage.tone === "success" ? "border-success bg-success/10 text-ink-2" : actionMessage.tone === "warning" ? "border-warning bg-warning/10 text-warning" : "border-danger bg-danger/10 text-danger"}`}
          role="status"
        >
          {actionMessage.text}
        </div>
      ) : null}
      {progress.length ? (
        <section className="mt-7">
          <SectionLabel trailing={t("explorerPage.sources", { length: progress.length })}>{t("explorer.trace")}</SectionLabel>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {progress.map((item) => (
              <div
                key={item.id}
                className="flex items-start justify-between gap-3 border-t border-rule py-4"
              >
                <div className="min-w-0">
                  <p className="truncate text-ui font-medium">{item.name}</p>
                  <p className="truncate text-meta text-ink-3">{item.detail}</p>
                </div>
                <StateChip tone={progressTone(item.state)}>{item.state}</StateChip>
              </div>
            ))}
          </div>
          {failedIndexers > 0 && candidates.length > 0 ? (
            <p className="mt-2 text-meta text-warning">{(Boolean(failedIndexers === 1) ? t("explorerPage.degradedResultSetIndexerFailed", { failedIndexers }) : t("explorerPage.degradedResultSetIndexersFailed", { failedIndexers }))}</p>
          ) : null}
        </section>
      ) : null}
      {manualVideo.dialog}
      {manualVideo.feedback && <p className="mt-4 break-words text-ui" role={manualVideo.uncertain ? "alert" : "status"}>{manualVideo.feedback}</p>}
      {videoTicket && (comparison.isError ? <div className="mt-4"><p role="alert" className="text-ui"><span>{t("videoCompare.readError")}</span> <span>VIDEO-COMPARISON</span> <span>{comparison.error.message}</span></p><Button disabled={comparison.isFetching} onClick={() => void comparison.refetch()}>{t("videoCompare.retry")}</Button></div> : comparison.isPending || comparison.isFetching ? <p className="mt-4 text-meta" role="status">{t("videoCompare.loading")}</p> : null)}
      {isSoulseekTarget(activeResourceRef) ? (
        <ExplorerSoulseekSource
          key={`${activeResourceRef}#${searchRun}`}
          resourceRef={activeResourceRef}
          role={session.data?.user.role}
          observe={observe}
        />
      ) : (
        <section className="mt-8">
          <SectionLabel
            trailing={
              evaluation
                ? t("explorerPage.candidatesAccepted", { length: candidates.length, acceptedCount, value: evaluation.fromCache ? t("explorerPage.cached") : "" })
                : undefined
            }
          >
            {t("explorer.results")}
          </SectionLabel>
          {candidates.length ? (
            <>
              <div className="grid gap-3 border-t border-rule py-4 md:grid-cols-2 xl:grid-cols-5">
                <FormField label={t("explorerPage.decision")} htmlFor="candidate-filter">
                  <SelectInput
                    id="candidate-filter"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value as CandidateFilter)}
                  >
                    <option value="all">{t("explorerPage.allCandidates")}</option>
                    <option value="accepted">{t("explorerPage.accepted")}</option>
                    <option value="rejected">{t("explorerPage.rejectedDelayed")}</option>
                  </SelectInput>
                </FormField>
                <FormField label={t("explorerPage.protocol")} htmlFor="candidate-protocol">
                  <SelectInput
                    id="candidate-protocol"
                    value={protocol}
                    onChange={(event) => setProtocol(event.target.value as typeof protocol)}
                  >
                    <option value="all">{t("explorerPage.allProtocols")}</option>
                    <option value="torrent">{t("explorerPage.torrent")}</option>
                    <option value="usenet">{t("explorerPage.usenet")}</option>
                    <option value="unknown">{t("explorerPage.unknown")}</option>
                  </SelectInput>
                </FormField>
                <FormField label={t("explorerPage.sort")} htmlFor="candidate-sort">
                  <SelectInput
                    id="candidate-sort"
                    value={sort}
                    onChange={(event) => setSort(event.target.value as CandidateSort)}
                  >
                    <option value="policy">{t("explorerPage.policyRank")}</option>
                    <option value="seeders">{t("explorerPage.seeders")}</option>
                    <option value="age">{t("explorerPage.newest")}</option>
                    <option value="size">{t("explorerPage.largest")}</option>
                    <option value="size-asc">{t("explorerPage.smallest")}</option>
                    <option value="title">{t("explorerPage.title")}</option>
                  </SelectInput>
                </FormField>
                <div className="md:col-span-2">
                  <FormField label={t("explorerPage.filterTitleOrSource")} htmlFor="candidate-query">
                    <TextInput
                      id="candidate-query"
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={t("explorerPage.codecGroupSource")}
                    />
                  </FormField>
                </div>
              </div>
              {audiobookTarget ? (
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <Toggle
                    id="candidate-hide-abridged"
                    label={t("om050.hideAbridged")}
                    checked={hideAbridged}
                    onChange={setHideAbridged}
                  />
                  {hiddenAbridgedCount > 0 ? (
                    <span className="text-meta text-ink-3" role="status">
                      {t("om050.hiddenAbridged", { count: hiddenAbridgedCount })}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <p className="mt-2 text-right text-meta text-ink-3">{t("explorerPage.showingOfDisplayIsBounded", { length: visible.length, length2: candidates.length })}</p>
              <div className="mt-3 overflow-hidden rounded-panel border border-rule">
                {visibleGroups.map((group) => (
                  <Fragment key={group.format ?? "unknown"}>
                  {bookResults ? (
                    <div className="border-b border-rule bg-raised px-3 py-2">
                      <h3 className="flex flex-wrap items-center gap-2 text-ui font-semibold">
                        {group.format ?? t("bookReleaseGroups.unknown")}
                        {group.desired ? <StateChip tone="info">{t("bookReleaseGroups.desired")}</StateChip> : null}
                      </h3>
                      <p className="text-meta text-ink-3">{t("bookReleaseGroups.claim")}</p>
                    </div>
                  ) : null}
                {group.candidates.map((candidate) => (
                  <Fragment key={candidate.groupKey}>
                  <CandidateRow
                    candidate={candidate}
                    resourceRef={activeResourceRef}
                    expanded={expanded === candidate.groupKey}
                    onToggle={(key) => setExpanded((current) => (current === key ? null : key))}
                    onCopy={(title) => void copyTitle(title)}
                    onAcquire={(item) => void acquire(item)}
                    onAcquireAnyway={isVideoSearchRef(activeResourceRef) && !pilotAvailable ? (item) => void manualVideo.acquire(item.groupKey, item.title, baseline ? <VideoComparisonWarnings baseline={baseline} /> : <p>{t("videoCompare.unknown")}</p>, refusalReasons(item)) : undefined}
                    comparison={baseline && isVideoSearchRef(activeResourceRef) ? <VideoCandidateComparison key={JSON.stringify([videoTicket, baseline.fingerprint, candidate.groupKey])} baseline={baseline} candidate={candidate} /> : undefined}
                    acquireDisabledLabel={isVideoSearchRef(activeResourceRef) && !pilotAvailable ? manualVideo.uncertain ? t("videoCompare.uncertainShort") : manualVideo.blocked ? t("videoCompare.busyShort") : videoIntentFor(candidate.groupKey) !== null && manualVideo.accepted(videoIntentFor(candidate.groupKey)!) ? t("videoCompare.acceptedShort") : !canOperate(role) ? t("videoCompare.readOnly") : observeQuery.observing ? t("candidateRow.observeActive") : t("videoCompare.reviewNeeded") : undefined}
                    acquiring={acquiring === candidate.groupKey}
                    acquireDisabled={
                      (pilotAvailable && (Boolean(acquiring) || candidate.protocol !== "torrent")) ||
                      (isVideoSearchRef(activeResourceRef) && !pilotAvailable && (!videoAllowed || !baseline || videoComparisonEligibility(baseline, candidate.groupKey).lane === "blocked" || manualVideo.blocked || (videoIntentFor(candidate.groupKey) !== null && manualVideo.accepted(videoIntentFor(candidate.groupKey)!)))) ||
                      (observe === true && !pilotAvailable) ||
                      (activeResourceRef.startsWith("audiobook-edition:") &&
                        !audioAcquisitionReady())
                    }
                    audioReviewReady={audioAcquisitionReady()}
                    recommended={evaluation?.winnerGroupKey === candidate.groupKey}
                    largestSize={Math.max(0, ...visible.map((item) => item.sizeBytes ?? 0)) || null}
                    scoreThreshold={evaluation?.scoreThreshold ?? null}
                    scoreScale={scoreScale}
                  />
                  {seriesTarget && isPackClaim(candidate.parsed as PackParsedClaims) ? (
                    <PackContentsLine
                      parsed={candidate.parsed as PackParsedClaims}
                      coverage={packCoverage.data}
                      loading={packCoverage.isPending}
                      failed={packCoverage.isError}
                    />
                  ) : null}
                  </Fragment>
                ))}
                  </Fragment>
                ))}
                {!visible.length ? (
                  <EmptyState
                    title={t("explorerPage.noCandidatesMatchTheseFilters")}
                    description={t("explorerPage.changeTheDecisionProtocolOr")}
                  />
                ) : null}
              </div>
            </>
          ) : running ? (
            <div className="py-12 text-center" aria-live="polite">
              <StateChip tone="info">{t("explorerPage.searching2")}</StateChip>
              <p className="mt-2 text-ui text-ink-3">{t("explorerPage.candidatesWillAppearAfterThe")}</p>
            </div>
          ) : evaluation ? (
            <EmptyState
              title={t("explorer.empty")}
              description={
                progress.length === 0
                  ? t("explorerPage.noEligibleIndexersWereAvailable")
                  : failedIndexers === progress.length
                    ? t("explorerPage.allQueriedIndexersFailedReview")
                    : t("explorerPage.theCompletedSearchReturnedNo")
              }
            />
          ) : (
            <EmptyState
              title={t("explorerPage.chooseACanonicalTarget")}
              description={t("explorerPage.openInteractiveSearchFromA")}
            />
          )}
        </section>
      )}
    </div>
  );
}
