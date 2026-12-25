import { formatBytes } from "../lib/format.js";
import { useEffect, useMemo, useState } from "react";
import {
  START_POSITION,
  nextPosition,
  previousPosition,
  readScanPosition,
  scanRange,
  writeScanPosition,
  type ScanPosition,
} from "../lib/scan-position.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { episodeLabel, recoveryApplyReport, type RecoveryApplyInput, type RecoveryApplyReport } from "../lib/recovery-apply-report.js";
import { ExistingLibraryPanel, labels as existingLibraryLabels } from "../components/ExistingLibraryPanel.js";
import { UiIcon } from "../components/UiIcon.js";
import { SearchArtwork } from "../components/SearchArtwork.js";
import {
  reconstructionPosterLookup,
  reconstructionPosterUrl,
  reconstructionTargetRoot,
  reconstructionVersionLabel,
} from "../lib/reconstruction-card.js";
import { readinessChecklist } from "../lib/readiness-checklist.js";
import { REBUILD_DOMAINS, rebuildDomainAnchor, rebuildDomainFromHash, type RebuildDomain } from "../lib/rebuild-domain-links.js";
import {
  Button,
  EmptyState,
  PageHeader,
  Panel,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { PACK_SELECTION_LIMIT, selectAllPackCandidates } from "../lib/recovery-actions.js";
import { candidateBindBlockedReason, filterRecoveryCandidates, type RecoveryStatusFilter } from "../lib/recovery-candidate-list.js";
import { MovieImportIdentity } from "../components/MovieImportIdentity.js";
import { SeriesFolderImport } from "../components/SeriesFolderImport.js";
import { movieImportTmdbId, type MovieImportChoice } from "../lib/movie-import.js";

type Domain = "movie" | "series";
type CandidateStatus = "available" | "registered" | "review";

interface RecoveryRoot {
  id: string;
  domain: Domain;
  path: string;
}
interface RecoveryCandidate {
  id: string;
  rootId: string;
  domain: Domain;
  relativePath: string;
  sizeBytes: number;
  mtime: string;
  status: CandidateStatus;
  title: string | null;
  confidence: number;
  reason: string | null;
  evidence: { signal: string; detail: string; weight: number }[];
  fields: Record<string, unknown>;
}
export interface RestoreRebuildPreflight {
  roots: {
    id: string;
    domain: string | null;
    status: "available" | "unavailable" | "unsupported";
  }[];
  categories: {
    actionableExistingBinding: {
      count: number;
      total: number;
      reviewRequired: number;
      evaluation: {
        sourceAssets: number;
        evaluatedAssets: number;
        limit: number;
        truncated: boolean;
      };
    };
    reviewOnlyUnregistered: {
      count: number;
      stale: number;
      scannedAt: string | null;
      evaluation: {
        observedUniquePaths: number;
        evaluatedCandidates: number;
        limit: number;
        truncated: boolean;
      };
    };
    representationGaps: {
      count: number;
      truncated: boolean;
      byDomain: Record<string, number>;
      byKind: Record<string, number>;
    };
    unsupportedOrUnavailableRoots: {
      count: number;
      unavailableRoots: number;
      unsupportedRoots: number;
    };
  };
  handoffs: {
    repairs: string;
    representationGaps: string;
    unregisteredMedia: string;
    integrity: string;
  };
}
interface RecoveryPageResult {
  root: RecoveryRoot;
  candidates: RecoveryCandidate[];
  cursor: string | null;
  scannedEntries: number;
  skipped: number;
}
interface RecoveryTarget {
  id: string;
  domain: Domain;
  label: string;
  detail: string;
  available: boolean;
}
interface RepresentationSlot {
  key: string;
  label: string;
  rootFolderId: string | null;
}
interface RepresentationProfile {
  id: string;
  name: string;
  domain: string;
  slots: RepresentationSlot[];
}
interface ReconstructionPreview {
  status: "ready";
  identity: {
    title: string;
    year: number | null;
    aliases: Array<{ provider: string; namespace: "movie" | "series"; value: string }>;
  };
  episode?: {
    title: string;
    seasonNumber: number;
    episodeNumber: number;
  };
  seasonNumber?: number | null;
  seasonNumbers?: number[];
  items?: Array<{
    episode: {
      title: string;
      seasonNumber: number;
      episodeNumber: number;
    };
    source: {
      relativePath: string;
      episodeNfoRelativePath: string;
    };
    mediaSha256?: string;
    episodeNfoSha256: string;
  }>;
  selection: {
    representationProfileId: string;
    slotKey: string;
    rootFolderId: string;
    qualityProfileId: string | null;
  };
  source: {
    rootId: string;
    relativePath: string;
    nfoRelativePath?: string | null;
    episodeNfoRelativePath?: string;
    seriesNfoRelativePath?: string;
  };
  mediaSha256: string;
  nfoSha256?: string | null;
  episodeNfoSha256?: string;
  seriesNfoSha256?: string;
  previewToken: string;
  mediaBytesMutated: false;
}

const STATUS_TONE: Record<CandidateStatus, "success" | "neutral" | "warning"> = {
  available: "success",
  registered: "neutral",
  review: "warning",
};

function candidateSeriesShowDirectory(
  candidate: Pick<RecoveryCandidate, "domain" | "relativePath">
): string | null {
  if (candidate.domain !== "series") return null;
  const segments = candidate.relativePath.split("/").filter(Boolean);
  return segments.length >= 2 ? segments[0]! : null;
}

function candidateEpisodeNumbers(
  candidate: Pick<RecoveryCandidate, "domain" | "fields">
): number[] {
  if (candidate.domain !== "series" || !Array.isArray(candidate.fields.episodes)) return [];
  return [
    ...new Set(
      candidate.fields.episodes.filter(
        (value): value is number =>
          typeof value === "number" && Number.isInteger(value) && value > 0
      )
    ),
  ].sort((left, right) => left - right);
}

function requiredRecoveryTargetCount(
  candidate: Pick<RecoveryCandidate, "domain" | "fields">
): number {
  return Math.max(1, candidateEpisodeNumbers(candidate).length);
}

function padEpisodeNumber(value: number): string {
  return String(value).padStart(2, "0");
}

function candidateEpisodeLabel(candidate: Pick<RecoveryCandidate, "domain" | "fields">): string {
  const episodes = candidateEpisodeNumbers(candidate);
  const season =
    typeof candidate.fields.season === "number" && Number.isInteger(candidate.fields.season)
      ? candidate.fields.season
      : null;
  if (season == null || episodes.length === 0) return t("videoRecoveryPage.episodeSelection");
  const prefix = `S${padEpisodeNumber(season)}`;
  if (episodes.length === 1) return `${prefix}E${padEpisodeNumber(episodes[0]!)}`;
  const consecutive = episodes.every(
    (episode, index) => index === 0 || episode === episodes[index - 1]! + 1
  );
  return consecutive
    ? `${prefix}E${padEpisodeNumber(episodes[0]!)}–E${padEpisodeNumber(episodes.at(-1)!)}`
    : `${prefix}${episodes.map((episode) => `E${padEpisodeNumber(episode)}`).join("/")}`;
}

export function buildVideoRecoveryBindPayload(
  candidate: Pick<RecoveryCandidate, "rootId" | "relativePath" | "id">,
  targetIds: string[]
) {
  return {
    rootId: candidate.rootId,
    relativePath: candidate.relativePath,
    candidateId: candidate.id,
    targetIds: [...targetIds],
  };
}

export function RecoveryTargetPicker({
  candidate,
  targets,
  selectedTargetIds,
  onChange,
}: {
  candidate: Pick<RecoveryCandidate, "domain" | "fields">;
  targets: RecoveryTarget[];
  selectedTargetIds: string[];
  onChange: (targetIds: string[]) => void;
}) {
  const required = requiredRecoveryTargetCount(candidate);
  const multiple = required > 1;
  return (
    <div className="grid gap-2">
      {multiple && (
        <p className="border-l-2 border-info pl-3 text-xs text-ink-2">{t("videoRecoveryPage.selectExactlyEmptyEpisodeRepresentations", { required, candidateEpisodeLabel: candidateEpisodeLabel(candidate) })}
        </p>
      )}
      {targets.map((target) => {
        const checked = selectedTargetIds.includes(target.id);
        return (
          <label
            key={target.id}
            className={`flex min-h-11 items-start gap-3 rounded-panel border px-3 py-2 ${target.available ? "border-rule bg-canvas" : "border-rule/60 bg-raised text-ink-3"}`}
          >
            <input
              type={multiple ? "checkbox" : "radio"}
              name={multiple ? undefined : "video-recovery-target"}
              className="mt-1 accent-accent"
              checked={checked}
              disabled={!target.available}
              onChange={() =>
                onChange(
                  multiple
                    ? checked
                      ? selectedTargetIds.filter((id) => id !== target.id)
                      : [...selectedTargetIds, target.id]
                    : [target.id]
                )
              }
            />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{target.label}</span>
              <span className="block text-meta text-ink-3">{target.detail}</span>
            </span>
            <StateChip tone={target.available ? "success" : "neutral"}>
              {target.available ? t("videoRecoveryPage.empty") : t("videoRecoveryPage.filled")}
            </StateChip>
          </label>
        );
      })}
    </div>
  );
}

export function ReadinessPreflight({
  data,
  pending,
  error,
  onRetry,
}: {
  data: RestoreRebuildPreflight | undefined;
  pending: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  const categories = data?.categories;
  const empty =
    categories !== undefined &&
    categories.actionableExistingBinding.total === 0 &&
    categories.reviewOnlyUnregistered.evaluation.observedUniquePaths === 0 &&
    categories.representationGaps.count === 0 &&
    categories.unsupportedOrUnavailableRoots.count === 0 &&
    !categories.actionableExistingBinding.evaluation.truncated &&
    !categories.reviewOnlyUnregistered.evaluation.truncated &&
    !categories.representationGaps.truncated;

  return (
    <Panel
      title={t("videoRecoveryPage.readinessPreflight")}
      description={t("videoRecoveryPage.aReadOnlyViewOf")}
    >
      {pending && (
        <p role="status" className="text-sm text-ink-3">{t("videoRecoveryPage.checkingReadiness")}</p>
      )}
      {error && (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-sm text-danger">{t("videoRecoveryPage.readinessCouldNotBeChecked", { message: error.message })}
          </p>
          <Button onClick={onRetry}>{t("videoRecoveryPage.retry")}</Button>
        </div>
      )}
      {data && empty && (
        <EmptyState
          title={t("videoRecoveryPage.noRestoreRebuildEvidenceYet")}
          description={t("videoRecoveryPage.runLibraryIntegrityOrInspect")}
        />
      )}
      {data && !empty && (
        <div className="grid gap-3 text-sm">
          {/* OP117: the preflight as a checklist; every open or bounded check links to its fix */}
          <ul aria-label={t("readinessCheck.label")} className="grid gap-1">
            {readinessChecklist(data).map((check) => (
              <li key={check.key} className="flex flex-wrap items-center gap-2">
                <UiIcon
                  name={check.state === "clear" ? "check_circle" : "warning"}
                  className={check.state === "clear" ? "text-success" : "text-warning"}
                />
                <span>{t(`readinessCheck.${check.key}`)}</span>
                <span className="text-meta text-ink-3">{t(`readinessCheck.state.${check.state}`)}</span>
                {check.fixHref && (
                  <a className="text-meta text-ink underline" href={check.fixHref}>{t("readinessCheck.fix")}</a>
                )}
              </li>
            ))}
          </ul>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            <div className="border border-rule p-3">
              <p className="font-medium">{t("videoRecoveryPage.existingBindings")}</p>
              <p className="mt-1">
                {t("videoRecoveryPage.readyReview", { count: data.categories.actionableExistingBinding.count, reviewRequired: data.categories.actionableExistingBinding.reviewRequired })}</p>
            </div>
            <div className="border border-rule p-3">
              <p className="font-medium">{t("videoRecoveryPage.unregisteredMedia")}</p>
              <p className="mt-1">
                {t("videoRecoveryPage.reviewStaleExcluded", { count: data.categories.reviewOnlyUnregistered.count, stale: data.categories.reviewOnlyUnregistered.stale })}</p>
            </div>
            <div className="border border-rule p-3">
              <p className="font-medium">{t("videoRecoveryPage.representationGaps")}</p>
              <p className="mt-1">
                {(Boolean(data.categories.representationGaps.count === 1) ? t("videoRecoveryPage.contradiction", { count: data.categories.representationGaps.count, value: data.categories.representationGaps.truncated ? t("videoRecoveryPage.bounded") : "" }) : t("videoRecoveryPage.contradictions", { count: data.categories.representationGaps.count, value: data.categories.representationGaps.truncated ? t("videoRecoveryPage.bounded") : "" }))}
              </p>
            </div>
            <div className="border border-rule p-3">
              <p className="font-medium">{t("videoRecoveryPage.unavailableOrUnsupportedRoots")}</p>
              <p className="mt-1">
                {t("videoRecoveryPage.unavailableUnsupported", { unavailableRoots: data.categories.unsupportedOrUnavailableRoots.unavailableRoots, unsupportedRoots: data.categories.unsupportedOrUnavailableRoots.unsupportedRoots })}</p>
            </div>
          </div>
          {data.categories.actionableExistingBinding.evaluation.truncated && (
            <p role="status" className="border-l-2 border-warning pl-3 text-xs text-ink-2">{t("videoRecoveryPage.repairEvidenceIsBoundedTo", { evaluatedAssets: data.categories.actionableExistingBinding.evaluation.evaluatedAssets.toLocaleString(
                "en-US"
              ), sourceAssets: data.categories.actionableExistingBinding.evaluation.sourceAssets.toLocaleString(
                "en-US"
              ) })}</p>
          )}
          {data.categories.reviewOnlyUnregistered.evaluation.truncated && (
            <p role="status" className="border-l-2 border-warning pl-3 text-xs text-ink-2">{t("videoRecoveryPage.integrityEvidenceIsBoundedTo", { evaluatedCandidates: data.categories.reviewOnlyUnregistered.evaluation.evaluatedCandidates.toLocaleString(
                "en-US"
              ), observedUniquePaths: data.categories.reviewOnlyUnregistered.evaluation.observedUniquePaths.toLocaleString(
                "en-US"
              ) })}</p>
          )}
          <div className="flex flex-wrap gap-3 text-xs">
            <a className="underline" href={data.handoffs.repairs}>{t("videoRecoveryPage.reviewRepairs")}</a>
            <a className="underline" href={data.handoffs.representationGaps}>{t("videoRecoveryPage.reviewRepresentationGaps")}</a>
            <a className="underline" href={data.handoffs.unregisteredMedia}>{t("videoRecoveryPage.reviewUnregisteredMedia")}</a>
            <a className="underline" href={data.handoffs.integrity}>{t("videoRecoveryPage.openIntegrity")}</a>
          </div>
        </div>
      )}
    </Panel>
  );
}

/**
 * Rebuild from Media beyond Movies/Series (master TODO 263): the existing-library adoption covers
 * Music, Books, Audiobooks, Comics, Podcasts, creator media and ROMs with an Observe-safe preview and
 * an apply that never moves media. Mounted only when opened, so this page reads nothing extra.
 */
function OtherDomainsRebuild() {
  // OP118: #rebuild-<domain> opens this panel and lands on that domain's section
  const [target, setTarget] = useState<RebuildDomain | null>(() =>
    typeof window === "undefined" ? null : rebuildDomainFromHash(window.location.hash)
  );
  const [open, setOpen] = useState(target !== null);
  useEffect(() => {
    if (!open || !target) return;
    const timer = window.setInterval(() => {
      const section = document.getElementById(rebuildDomainAnchor(target));
      if (!section) return;
      window.clearInterval(timer);
      section.scrollIntoView({ block: "start" });
    }, 100);
    const stop = window.setTimeout(() => window.clearInterval(timer), 5000);
    return () => { window.clearInterval(timer); window.clearTimeout(stop); };
  }, [open, target]);
  return (
    <details
      className="rounded-panel border border-rule p-4"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium text-ink">{t("videoRecoveryPage.rebuildOtherMediaDomainsFrom")}</summary>
      <p className="mt-2 text-meta text-ink-3">{t("videoRecoveryPage.musicBooksAudiobooksComicsPodcasts")}</p>
      <nav aria-label={t("rebuildDomains.jumpTo")} className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-meta">
        {REBUILD_DOMAINS.map((domain) => (
          <a
            key={domain}
            href={`#${rebuildDomainAnchor(domain)}`}
            className="text-ink underline"
            onClick={() => { setTarget(domain); setOpen(true); }}
          >
            {existingLibraryLabels[domain] ?? domain}
          </a>
        ))}
      </nav>
      {open && (
        <div className="mt-4">
          <ExistingLibraryPanel />
        </div>
      )}
    </details>
  );
}

export function VideoRecoveryPage() {
  const qc = useQueryClient();
  const [rootId, setRootId] = useState("");
  // OP115: the scan position (pages visited and their item counts), remembered per root
  const [position, setPosition] = useState<ScanPosition>(START_POSITION);
  const cursorHistory = position.cursors;
  useEffect(() => writeScanPosition(rootId, position), [rootId, position]);
  const [selectedCandidateId, setSelectedCandidateId] = useState("");
  // OP112: search and filter the scanned page of candidates
  const [candidateQuery, setCandidateQuery] = useState("");
  const [candidateStatus, setCandidateStatus] = useState<RecoveryStatusFilter>("all");
  const [targetQueryInput, setTargetQueryInput] = useState("");
  const [targetQuery, setTargetQuery] = useState("");
  const [targetIds, setTargetIds] = useState<string[]>([]);
  const [workflow, setWorkflow] = useState<"bind" | "reconstruct" | "reconstruct-pack">("bind");
  const [packCandidateIds, setPackCandidateIds] = useState<string[]>([]);
  const [representationProfileId, setRepresentationProfileId] = useState("");
  const [slotKey, setSlotKey] = useState("");
  // Library import: the TMDB movie confirmed for a movie folder without an NFO
  const [movieImportChoice, setMovieImportChoice] = useState<MovieImportChoice | null>(null);
  const [reviewedReconstruction, setReviewedReconstruction] =
    useState<ReconstructionPreview | null>(null);
  // OP110: a preview that a changed selection threw away says so, instead of silently vanishing
  const [seenPreview, setSeenPreview] = useState<ReconstructionPreview | null>(null);
  const [previewExpired, setPreviewExpired] = useState(false);
  if (seenPreview !== reviewedReconstruction) {
    setPreviewExpired(seenPreview !== null && reviewedReconstruction === null);
    setSeenPreview(reviewedReconstruction);
  }
  const [notice, setNotice] = useState<string | null>(null);
  // OP116: the report of the last apply stays until it is closed or the next apply replaces it
  const [applyReport, setApplyReport] = useState<RecoveryApplyReport | null>(null);

  const roots = useQuery({
    queryKey: ["recovery", "video", "roots"],
    queryFn: () => api<{ roots: RecoveryRoot[] }>("/recovery/video/roots"),
  });
  const preflight = useQuery({
    queryKey: ["recovery", "restore-rebuild", "preflight"],
    queryFn: () => api<RestoreRebuildPreflight>("/workbench/restore-rebuild/preflight"),
  });
  const observe = useObserveMode();
  const currentCursor = cursorHistory[cursorHistory.length - 1] ?? null;
  const scan = useQuery({
    queryKey: ["recovery", "video", "scan", rootId, currentCursor],
    queryFn: () => {
      const params = new URLSearchParams({ rootId, limit: "100" });
      if (currentCursor) params.set("cursor", currentCursor);
      return api<RecoveryPageResult>(`/recovery/video/scan?${params}`);
    },
    enabled: Boolean(rootId),
  });

  const candidates = scan.data?.candidates ?? [];
  const selectedCandidate = useMemo(
    () => candidates.find((candidate) => candidate.id === selectedCandidateId) ?? null,
    [candidates, selectedCandidateId]
  );
  const domain = selectedCandidate?.domain ?? scan.data?.root.domain ?? null;
  const packCandidates = useMemo(() => {
    if (!selectedCandidate || selectedCandidate.domain !== "series") return [];
    const showDirectory = candidateSeriesShowDirectory(selectedCandidate);
    if (!showDirectory) return [];
    return candidates.filter(
      (candidate) =>
        candidate.domain === "series" &&
        candidate.rootId === selectedCandidate.rootId &&
        candidate.status !== "registered" &&
        candidateSeriesShowDirectory(candidate) === showDirectory
    );
  }, [candidates, selectedCandidate]);
  const targets = useQuery({
    queryKey: ["recovery", "video", "targets", domain, targetQuery],
    queryFn: () => {
      if (!domain) throw new Error(t("videoRecoveryPage.chooseARecoveryCandidateFirst"));
      return api<{ targets: RecoveryTarget[] }>(
        `/recovery/video/targets?${new URLSearchParams({ domain, q: targetQuery })}`
      );
    },
    enabled: Boolean(selectedCandidate && domain && workflow === "bind"),
  });
  const reconstructionDomain =
    workflow === "bind" ? null : (selectedCandidate?.domain ?? null);
  const representationProfiles = useQuery({
    queryKey: ["representation-profiles", reconstructionDomain, "reconstruction"],
    queryFn: () => {
      if (!reconstructionDomain) throw new Error(t("videoRecoveryPage.chooseAReconstructionCandidateFirst"));
      return api<{ profiles: RepresentationProfile[] }>(
        `/representation-profiles?domain=${reconstructionDomain}`
      );
    },
    enabled: Boolean(reconstructionDomain),
  });
  const selectedProfile = useMemo(
    () =>
      representationProfiles.data?.profiles.find(
        (profile) => profile.id === representationProfileId
      ) ?? null,
    [representationProfiles.data?.profiles, representationProfileId]
  );
  // OP114: the reviewed preview's poster (existing TMDB lookup on its own alias) and target root
  const posterLookup = reviewedReconstruction && selectedCandidate
    ? reconstructionPosterLookup(reviewedReconstruction.identity.aliases, selectedCandidate.domain)
    : null;
  const reconstructionPoster = useQuery({
    queryKey: ["recovery", "video", "reconstruction-poster", posterLookup?.domain, posterLookup?.query],
    queryFn: ({ signal }) =>
      api<{ results?: Array<{ posterUrl?: string | null }> }>(
        `/library/search?${new URLSearchParams({ domain: posterLookup!.domain, q: posterLookup!.query })}`,
        { signal }
      ),
    enabled: posterLookup !== null,
    staleTime: 10 * 60_000,
    retry: false,
  });
  const reconstructionRoots = useQuery({
    queryKey: ["root-folders", reconstructionDomain, "reconstruction-card"],
    queryFn: ({ signal }) =>
      api<{ rootFolders: Array<{ id: string; path: string }> }>(
        `/root-folders?${new URLSearchParams({ domain: reconstructionDomain ?? "" })}`,
        { signal }
      ),
    enabled: Boolean(reviewedReconstruction && reconstructionDomain),
    staleTime: 60_000,
  });

  const bind = useMutation({
    mutationFn: () => {
      if (!selectedCandidate || targetIds.length !== requiredRecoveryTargetCount(selectedCandidate))
        throw new Error(t("videoRecoveryPage.chooseTheExactTargetSet"));
      return api<{ status: "bound" | "already-bound"; mediaBytesMutated: false }>(
        "/recovery/video/bind",
        {
          method: "POST",
          body: JSON.stringify(buildVideoRecoveryBindPayload(selectedCandidate, targetIds)),
        }
      );
    },
    onSuccess: async (result) => {
      setApplyReport(recoveryApplyReport(bindReportInput({ status: result.status })));
      setNotice(
        result.status === "already-bound"
          ? t("residual.this_exact_physical_file_was_already_attached_to_the_c35b13")
          : t("residual.representation_restored_media_bytes_were_not_moved_r_903cd9")
      );
      setSelectedCandidateId("");
      setTargetIds([]);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["recovery", "video", "scan"] }),
        qc.invalidateQueries({ queryKey: ["recovery", "video", "targets"] }),
      ]);
    },
    onError: (error: Error) => {
      // OP116: only an apply the server answered gets a report; a local precondition is a notice
      if (error instanceof ApiRequestError) setApplyReport(recoveryApplyReport(bindReportInput({ error: error.message })));
      setNotice(error.message);
    },
  });

  function bindReportInput(outcome: RecoveryApplyInput["outcome"]): RecoveryApplyInput {
    return {
      kind: "bind",
      title: selectedCandidate?.title || selectedCandidate?.relativePath || "",
      items: [],
      outcome,
    };
  }
  function reconstructionReportInput(outcome: RecoveryApplyInput["outcome"]): RecoveryApplyInput {
    const preview = reviewedReconstruction;
    const title = preview
      ? `${preview.identity.title}${preview.identity.year ? ` (${preview.identity.year})` : ""}`
      : selectedCandidate?.title || selectedCandidate?.relativePath || "";
    return {
      kind: preview?.items ? "pack" : preview?.episode ? "episode" : "movie",
      title,
      items: preview?.items
        ? preview.items.map((item) => episodeLabel(item.episode))
        : preview?.episode
          ? [episodeLabel(preview.episode)]
          : [],
      outcome,
    };
  }

  const reconstructionSelection = () => {
    if (!selectedCandidate || !representationProfileId || !slotKey)
      throw new Error(t("videoRecoveryPage.chooseAReconstructionCandidateRepresenta"));
    const tmdbId =
      selectedCandidate.domain === "movie"
        ? movieImportTmdbId(movieImportChoice, selectedCandidate.id)
        : null;
    return {
      rootId: selectedCandidate.rootId,
      relativePath: selectedCandidate.relativePath,
      candidateId: selectedCandidate.id,
      representationProfileId,
      slotKey,
      ...(tmdbId ? { tmdbId } : {}),
    };
  };
  const reconstructionPackSelection = () => {
    if (
      !selectedCandidate ||
      selectedCandidate.domain !== "series" ||
      !representationProfileId ||
      !slotKey
    )
      throw new Error(t("videoRecoveryPage.chooseASeriesReconstructionCandidate"));
    const selected = packCandidates.filter((candidate) => packCandidateIds.includes(candidate.id));
    if (selected.length < 2 || selected.length > 20)
      throw new Error(t("videoRecoveryPage.chooseBetween2And20"));
    return {
      rootId: selectedCandidate.rootId,
      candidates: selected.map((candidate) => ({
        relativePath: candidate.relativePath,
        candidateId: candidate.id,
      })),
      representationProfileId,
      slotKey,
    };
  };
  const reconstructionPreview = useMutation({
    mutationFn: () => {
      if (!selectedCandidate) throw new Error(t("videoRecoveryPage.chooseAReconstructionCandidateFirst"));
      const endpoint =
        workflow === "reconstruct-pack"
          ? "/recovery/video/reconstruct-series-pack/preview"
          : selectedCandidate.domain === "series"
            ? "/recovery/video/reconstruct-series/preview"
            : "/recovery/video/reconstruct/preview";
      return api<ReconstructionPreview>(endpoint, {
        method: "POST",
        body: JSON.stringify(
          workflow === "reconstruct-pack" ? reconstructionPackSelection() : reconstructionSelection()
        ),
      });
    },
    onSuccess: (result) => {
      setReviewedReconstruction(result);
      setNotice(
        result.items
          ? t("residual.preview_ready_value0_episodes_across_value1_season_s_358478", { value0: result.items.length, value1: result.seasonNumbers?.length ?? 1 })
          : result.episode
            ? t("residual.preview_ready_the_authoritative_tvshow_nfo_episode_n_fe8b17")
            : t("residual.preview_ready_the_authoritative_local_nfo_complete_m_273b59")
      );
    },
    onError: (error: Error) => {
      setReviewedReconstruction(null);
      setNotice(error.message);
    },
  });
  const reconstructionApply = useMutation({
    mutationFn: () => {
      if (!reviewedReconstruction) throw new Error(t("videoRecoveryPage.previewReconstructionBeforeApply"));
      if (!selectedCandidate) throw new Error(t("videoRecoveryPage.chooseAReconstructionCandidateFirst"));
      const endpoint =
        workflow === "reconstruct-pack"
          ? "/recovery/video/reconstruct-series-pack/apply"
          : selectedCandidate.domain === "series"
            ? "/recovery/video/reconstruct-series/apply"
            : "/recovery/video/reconstruct/apply";
      return api<{
        status: "reconstructed" | "already-reconstructed";
        mediaBytesMutated: false;
      }>(endpoint, {
        method: "POST",
        body: JSON.stringify({
          ...(workflow === "reconstruct-pack"
            ? reconstructionPackSelection()
            : reconstructionSelection()),
          previewToken: reviewedReconstruction.previewToken,
        }),
      });
    },
    onSuccess: async (result) => {
      setApplyReport(recoveryApplyReport(reconstructionReportInput({ status: result.status })));
      const label = reviewedReconstruction?.items
        ? t("videoRecoveryPage.seriesPack")
        : reviewedReconstruction?.episode
          ? t("videoRecoveryPage.seriesEpisode")
          : "Movie";
      setNotice(
        result.status === "already-reconstructed"
          ? t("residual.this_exact_reviewed_value0_reconstruction_was_alread_80353d", { value0: label })
          : t("residual.value0_identity_and_selected_representation_reconstr_bdf005", { value0: label })
      );
      setSelectedCandidateId("");
      setPackCandidateIds([]);
      setRepresentationProfileId("");
      setSlotKey("");
      setReviewedReconstruction(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["recovery", "video", "scan"] }),
        qc.invalidateQueries({ queryKey: ["recovery", "video", "targets"] }),
      ]);
    },
    onError: (error: Error) => {
      if (error instanceof ApiRequestError) setApplyReport(recoveryApplyReport(reconstructionReportInput({ error: error.message })));
      setNotice(error.message);
    },
  });

  // Audit W6: fail closed — effectful recovery is offered only while Observe is known to be off.
  const planOnly = !observe.mutationsAllowed;
  const observeUnknown = !observe.known;
  const availableCount = candidates.filter((candidate) => candidate.status === "available").length;
  const shownCandidates = filterRecoveryCandidates(candidates, candidateQuery, candidateStatus);
  const reviewCount = candidates.filter((candidate) => candidate.status === "review").length;

  return (
    <div className="mx-auto flex max-w-[1600px] flex-col gap-4 px-3 pb-16 md:px-4">
      <PageHeader
        eyebrow={t("videoRecoveryPage.libraryRecovery")}
        title={t("videoRecoveryPage.restoreRebuild")}
        subtitle={t("videoRecoveryPage.reAdoptKnownMovieSeries")}
        actions={
          <div className="flex flex-wrap gap-2">
            <StateChip tone={planOnly ? "warning" : "success"}>
              {observeUnknown
                ? t("videoRecoveryPage.modeUnknownReadOnly")
                : planOnly
                  ? t("videoRecoveryPage.observeReadOnly")
                  : t("videoRecoveryPage.recoveryEnabled")}
            </StateChip>
            <StateChip tone={availableCount > 0 ? "info" : "neutral"}>
              {t("videoRecoveryPage.available", { availableCount })}</StateChip>
            <StateChip tone={reviewCount > 0 ? "warning" : "neutral"}>
              {t("videoRecoveryPage.review", { reviewCount })}</StateChip>
          </div>
        }
      />

      <OtherDomainsRebuild />

      {observeUnknown && (
        <div role="status" className="border-l-4 border-warning bg-warning/10 px-4 py-3 text-sm">
          {observe.isError
            ? t("videoRecoveryPage.theRuntimeModeCouldNot")
            : t("videoRecoveryPage.confirmingTheRuntimeModeRecovery")}
          {observe.isError && (
            <button
              type="button"
              className="ml-2 underline"
              onClick={() => void observe.refetch()}
            >{t("videoRecoveryPage.retry")}</button>
          )}
        </div>
      )}
      {planOnly && !observeUnknown && (
        <div role="status" className="border-l-4 border-warning bg-warning/10 px-4 py-3 text-sm">{t("videoRecoveryPage.observeIsActiveScanningTarget")}</div>
      )}
      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="border-l-4 border-info bg-info/10 px-4 py-3 text-sm"
        >
          {notice}
        </div>
      )}
      {applyReport && <ApplyReportPanel report={applyReport} onDismiss={() => setApplyReport(null)} />}

      <ReadinessPreflight
        data={preflight.data}
        pending={preflight.isPending}
        error={preflight.isError ? (preflight.error as Error) : null}
        onRetry={() => void preflight.refetch()}
      />

      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(22rem,0.8fr)]">
        <Panel
          title={t("videoRecoveryPage.1InspectRegisteredVideoRoots")}
          description={t("videoRecoveryPage.scanningIsBoundedSymlinkSafe")}
        >
          <div className="grid gap-3">
            <label className="grid gap-1 text-xs text-ink-2" htmlFor="recovery-root">{t("videoRecoveryPage.libraryRoot")}<select
                id="recovery-root"
                value={rootId}
                onChange={(event) => {
                  setRootId(event.target.value);
                  setPosition(readScanPosition(event.target.value));
                  setSelectedCandidateId("");
                  setTargetIds([]);
                  setWorkflow("bind");
                  setRepresentationProfileId("");
                  setSlotKey("");
                  setReviewedReconstruction(null);
                  setNotice(null);
                }}
                className="min-h-11 rounded-panel border border-rule bg-interactive px-3"
              >
                <option value="">{t("videoRecoveryPage.selectAMovieOrSeries")}</option>
                {(roots.data?.roots ?? []).map((root) => (
                  <option key={root.id} value={root.id}>
                    {root.domain === "movie" ? t("videoRecoveryPage.movies") : t("videoRecoveryPage.series")} · {root.path}
                  </option>
                ))}
              </select>
            </label>

            {roots.isError && (
              <p role="alert" className="text-sm text-danger">
                {roots.error.message}
              </p>
            )}
            {scan.isPending && rootId && (
              <p role="status" className="text-sm text-ink-3">{t("videoRecoveryPage.inspectingThisPage")}</p>
            )}
            {scan.isError && (
              <div className="flex items-center gap-2">
                <p role="alert" className="text-sm text-danger">
                  {scan.error.message}
                </p>
                <Button onClick={() => void scan.refetch()}>{t("videoRecoveryPage.retry")}</Button>
                {cursorHistory.length > 1 && (
                  // OP115: a remembered position that no longer works can be abandoned
                  <Button variant="ghost" onClick={() => setPosition(START_POSITION)}>
                    {t("scanPosition.restart")}
                  </Button>
                )}
              </div>
            )}

            {scan.data && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-y border-rule py-2 text-xs text-ink-3">
                  <span>{t("videoRecoveryPage.filesystemEntriesCheckedOnThis", { scannedEntries: scan.data.scannedEntries })}</span>
                  <span>{t("videoRecoveryPage.skippedSafely", { skipped: scan.data.skipped })}</span>
                </div>
                {candidates.length === 0 ? (
                  <EmptyState
                    title={t("videoRecoveryPage.noSupportedVideoFilesOn")}
                    description={t("videoRecoveryPage.continueToTheNextPage")}
                  />
                ) : (
                  <>
                  <div role="search" className="flex flex-wrap items-center gap-2 py-2">
                    <TextInput
                      type="search"
                      value={candidateQuery}
                      onChange={(event) => setCandidateQuery(event.target.value)}
                      aria-label={t("recoveryCandidates.searchLabel")}
                      placeholder={t("recoveryCandidates.searchLabel")}
                      className="min-w-[14rem] flex-1"
                    />
                    <SelectInput
                      value={candidateStatus}
                      onChange={(event) => setCandidateStatus(event.target.value as RecoveryStatusFilter)}
                      aria-label={t("recoveryCandidates.statusLabel")}
                    >
                      <option value="all">{t("recoveryCandidates.statusAll")}</option>
                      <option value="available">{t("recoveryCandidates.status.available")}</option>
                      <option value="review">{t("recoveryCandidates.status.review")}</option>
                      <option value="registered">{t("recoveryCandidates.status.registered")}</option>
                    </SelectInput>
                    <span className="text-meta text-ink-3">{t("recoveryCandidates.shown", { shown: shownCandidates.length, total: candidates.length })}</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[720px] text-left text-xs">
                      <thead className="border-b border-rule uppercase tracking-label text-ink-3">
                        <tr>
                          <th className="px-2 py-2">{t("videoRecoveryPage.status")}</th>
                          <th className="px-2 py-2">{t("videoRecoveryPage.candidate")}</th>
                          <th className="px-2 py-2">{t("videoRecoveryPage.evidence")}</th>
                          <th className="px-2 py-2 text-right">{t("videoRecoveryPage.size")}</th>
                          <th className="px-2 py-2 text-right">{t("videoRecoveryPage.action")}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-rule">
                        {shownCandidates.map((candidate) => (
                          <tr
                            key={candidate.id}
                            className={selectedCandidateId === candidate.id ? "bg-interactive" : ""}
                          >
                            <td className="px-2 py-2 align-top">
                              <StateChip tone={STATUS_TONE[candidate.status]}>
                                {candidate.status}
                              </StateChip>
                            </td>
                            <td className="max-w-[28rem] px-2 py-2 align-top">
                              <p className="font-medium text-ink">
                                {candidate.title ?? t("videoRecoveryPage.unresolvedVideo")}
                              </p>
                              <p className="mt-1 break-all font-mono text-meta text-ink-3">
                                {candidate.relativePath}
                              </p>
                              {candidate.reason && (
                                <p className="mt-1 text-ink-3">{candidate.reason}</p>
                              )}
                            </td>
                            <td className="px-2 py-2 align-top">
                              <span className="">
                                {Math.round(candidate.confidence * 100)}%
                              </span>
                              <p className="mt-1 max-w-[22rem] text-ink-3">
                                {candidate.evidence
                                  .slice(0, 3)
                                  .map((entry) => entry.detail)
                                  .join(" · ") || t("videoRecoveryPage.inventoryEvidenceOnly")}
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-2 py-2 text-right align-top text-ink-3">
                              {formatBytes(candidate.sizeBytes)}
                            </td>
                            <td className="px-2 py-2 text-right align-top">
                              <div className="flex flex-wrap justify-end gap-2">
                                <Button
                                  disabled={candidate.status !== "available"}
                                  onClick={() => {
                                    setWorkflow("bind");
                                    setSelectedCandidateId(candidate.id);
                                    setTargetQueryInput(candidate.title ?? "");
                                    setTargetQuery(candidate.title ?? "");
                                    setTargetIds([]);
                                    setPackCandidateIds([]);
                                    setRepresentationProfileId("");
                                    setSlotKey("");
                                    setReviewedReconstruction(null);
                                    setNotice(null);
                                  }}
                                >
                                  {selectedCandidateId === candidate.id && workflow === "bind"
                                    ? t("videoRecoveryPage.selected")
                                    : t("videoRecoveryPage.chooseExisting")}
                                </Button>
                                {candidate.status !== "registered" && (
                                  <Button
                                    onClick={() => {
                                      setWorkflow("reconstruct");
                                      setSelectedCandidateId(candidate.id);
                                      setTargetIds([]);
                                      setPackCandidateIds([]);
                                      setRepresentationProfileId("");
                                      setSlotKey("");
                                      setReviewedReconstruction(null);
                                      setNotice(null);
                                    }}
                                  >
                                    {candidate.domain === "movie"
                                      ? t("videoRecoveryPage.reconstructNewMovie")
                                      : t("videoRecoveryPage.reconstructSeriesEpisode")}
                                  </Button>
                                )}
                                {candidate.domain === "series" && candidate.status !== "registered" && (
                                  <Button
                                    onClick={() => {
                                      setWorkflow("reconstruct-pack");
                                      setSelectedCandidateId(candidate.id);
                                      setTargetIds([]);
                                      setPackCandidateIds([candidate.id]);
                                      setRepresentationProfileId("");
                                      setSlotKey("");
                                      setReviewedReconstruction(null);
                                      setNotice(null);
                                    }}
                                  >{t("videoRecoveryPage.reconstructSeriesPack")}</Button>
                                )}
                              </div>
                              {/* OP111: a blocked "choose existing" says why, in text, not only on hover */}
                              {candidateBindBlockedReason(candidate.status) && (
                                <p className="mt-1 text-meta text-ink-3">{t(candidateBindBlockedReason(candidate.status)!)}</p>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  </>
                )}
                <div className="flex items-center justify-between gap-2">
                  <Button
                    disabled={cursorHistory.length <= 1 || scan.isFetching}
                    onClick={() => {
                      setPosition((current) => previousPosition(current));
                      setSelectedCandidateId("");
                      setTargetIds([]);
                      setPackCandidateIds([]);
                      setReviewedReconstruction(null);
                    }}
                  >{t("videoRecoveryPage.previousPage")}</Button>
                  <span className="text-xs text-ink-3">
                    {candidates.length > 0
                      ? t("scanPosition.range", scanRange(position, candidates.length))
                      : t("videoRecoveryPage.page", { length: cursorHistory.length })}
                  </span>
                  <Button
                    disabled={!scan.data.cursor || scan.isFetching}
                    onClick={() => {
                      const cursor = scan.data?.cursor;
                      if (cursor)
                        setPosition((current) => nextPosition(current, cursor, candidates.length));
                      setSelectedCandidateId("");
                      setTargetIds([]);
                      setPackCandidateIds([]);
                      setReviewedReconstruction(null);
                    }}
                  >{t("videoRecoveryPage.nextPage")}</Button>
                </div>
              </>
            )}
          </div>
        </Panel>

        <Panel
          title={
            workflow === "reconstruct-pack"
              ? t("videoRecoveryPage.2ReconstructASeriesPack")
              : workflow === "reconstruct"
                ? selectedCandidate?.domain === "series"
                  ? t("videoRecoveryPage.2ReconstructOneSeriesEpisode")
                  : t("videoRecoveryPage.2ReconstructOneNewMovie")
                : t("videoRecoveryPage.2BindToExistingRepresentation")
          }
          description={
            workflow === "reconstruct-pack"
              ? t("videoRecoveryPage.boundedFirstRunRecoveryFor")
              : workflow === "reconstruct"
                ? selectedCandidate?.domain === "series"
                  ? t("videoRecoveryPage.boundedFirstRunRecoveryFrom")
                  : t("videoRecoveryPage.boundedMovieFirstRunRecovery")
                : t("videoRecoveryPage.theServerReChecksSource")
          }
        >
          {!selectedCandidate ? (
            <EmptyState
              title={t("videoRecoveryPage.chooseOneProvenCandidate")}
              description={t("videoRecoveryPage.reviewOrAlreadyRegisteredRows")}
            />
          ) : workflow === "reconstruct" || workflow === "reconstruct-pack" ? (
            <div className="grid gap-4">
              <div className="border-l-2 border-info pl-3 text-xs">
                <p className="font-medium text-ink">
                  {workflow === "reconstruct-pack"
                    ? t("videoRecoveryPage.authoritativeSeriesSeasonPackEpisode")
                    : selectedCandidate.domain === "series"
                      ? t("videoRecoveryPage.authoritativeSeriesEpisodeNfoEvidence")
                      : t("videoRecoveryPage.authoritativeLocalNfo")}
                </p>
                <p className="mt-1 break-all font-mono text-meta text-ink-3">
                  {selectedCandidate.relativePath}
                </p>
                <p className="mt-1 text-ink-3">
                  {workflow === "reconstruct-pack"
                    ? t("videoRecoveryPage.noFilenameIdentityInferenceChoose")
                    : selectedCandidate.domain === "series"
                      ? t("videoRecoveryPage.noFilenameIdentityInferenceThe")
                      : t("videoRecoveryPage.noFilenameIdentityInferenceThe2")}
                </p>
              </div>

              {workflow === "reconstruct" && selectedCandidate.domain === "movie" && (
                <MovieImportIdentity
                  candidate={selectedCandidate}
                  chosen={
                    movieImportTmdbId(movieImportChoice, selectedCandidate.id)
                      ? movieImportChoice
                      : null
                  }
                  onChoose={(choice) => {
                    setMovieImportChoice(choice);
                    setReviewedReconstruction(null);
                  }}
                />
              )}

              {workflow === "reconstruct-pack" && (
                <div className="grid gap-2">
                  <SectionLabel>{t("videoRecoveryPage.sameShowCandidatesSelect2")}</SectionLabel>
                  {packCandidates.length < 2 ? (
                    <EmptyState
                      title={t("videoRecoveryPage.noSeriesPackOnThis")}
                      description={t("videoRecoveryPage.atLeastTwoUnregisteredSeries")}
                    />
                  ) : (
                    <div className="grid gap-2">
                      {/* OP109: one action instead of ticking every ready candidate. */}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setPackCandidateIds(selectAllPackCandidates(packCandidates.map((candidate) => candidate.id), selectedCandidate.id));
                            setReviewedReconstruction(null);
                          }}
                        >
                          {t("videoRecoveryPage.selectAllReady", { count: Math.min(packCandidates.length, PACK_SELECTION_LIMIT) })}
                        </Button>
                        {packCandidates.length > PACK_SELECTION_LIMIT && (
                          <span className="text-meta text-ink-3">{t("videoRecoveryPage.selectAllReadyCapped", { limit: PACK_SELECTION_LIMIT })}</span>
                        )}
                      </div>
                      {packCandidates.map((candidate) => {
                        const checked = packCandidateIds.includes(candidate.id);
                        const anchor = candidate.id === selectedCandidate.id;
                        return (
                          <label
                            key={candidate.id}
                            className="flex min-h-11 items-start gap-3 rounded-panel border border-rule bg-canvas px-3 py-2"
                          >
                            <input
                              type="checkbox"
                              className="mt-1 accent-accent"
                              checked={checked}
                              disabled={anchor || (!checked && packCandidateIds.length >= 20)}
                              onChange={() => {
                                setPackCandidateIds((current) =>
                                  checked
                                    ? current.filter((id) => id !== candidate.id)
                                    : [...current, candidate.id]
                                );
                                setReviewedReconstruction(null);
                              }}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block font-medium">
                                {candidate.title ?? t("videoRecoveryPage.unresolvedSeriesEpisode")}
                              </span>
                              <span className="block break-all font-mono text-meta text-ink-3">
                                {candidate.relativePath}
                              </span>
                            </span>
                            <StateChip tone={anchor ? "neutral" : "success"}>
                              {anchor ? t("videoRecoveryPage.anchor") : candidateEpisodeLabel(candidate)}
                            </StateChip>
                          </label>
                        );
                      })}
                    </div>
                  )}
                  <p className="text-xs text-ink-3">
                    {t("videoRecoveryPage.selectedThisUiGroupingIs", { length: packCandidateIds.length })}</p>
                </div>
              )}

              <label className="grid gap-1 text-xs text-ink-2" htmlFor="reconstruction-profile">{t("videoRecoveryPage.representationProfile")}<select
                  id="reconstruction-profile"
                  value={representationProfileId}
                  onChange={(event) => {
                    setRepresentationProfileId(event.target.value);
                    setSlotKey("");
                    setReviewedReconstruction(null);
                  }}
                  className="min-h-11 rounded-panel border border-rule bg-interactive px-3"
                >
                  <option value="">{t("videoRecoveryPage.chooseAnExplicitProfile", { value: selectedCandidate.domain === "series" ? t("videoRecoveryPage.series") : t("videoRecoveryPage.movie") })}</option>
                  {(representationProfiles.data?.profiles ?? []).map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1 text-xs text-ink-2" htmlFor="reconstruction-slot">{t("videoRecoveryPage.representationSlot")}<select
                  id="reconstruction-slot"
                  value={slotKey}
                  disabled={!selectedProfile}
                  onChange={(event) => {
                    setSlotKey(event.target.value);
                    setReviewedReconstruction(null);
                  }}
                  className="min-h-11 rounded-panel border border-rule bg-interactive px-3"
                >
                  <option value="">{t("videoRecoveryPage.chooseAnExplicitSlot")}</option>
                  {(selectedProfile?.slots ?? []).map((slot) => (
                    <option key={slot.key} value={slot.key} disabled={!slot.rootFolderId}>
                      {slot.label} {!slot.rootFolderId ? t("videoRecoveryPage.noExplicitRoot") : ""}
                    </option>
                  ))}
                </select>
              </label>

              {representationProfiles.isError && (
                <p role="alert" className="text-sm text-danger">
                  {representationProfiles.error.message}
                </p>
              )}
              {reviewedReconstruction && (
                <div className="grid gap-2 border border-rule bg-raised p-3 text-xs">
                  {/* OP114: poster, title, year, version and target root as one card */}
                  <div className="flex gap-3">
                    <SearchArtwork
                      url={reconstructionPosterUrl(reconstructionPoster.data)}
                      className="h-24 w-16 shrink-0"
                    />
                    <div className="grid min-w-0 flex-1 content-start gap-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-ui font-semibold text-ink">
                          {reviewedReconstruction.identity.title}
                          {reviewedReconstruction.identity.year != null
                            ? ` (${reviewedReconstruction.identity.year})`
                            : ""}
                        </p>
                        <StateChip tone="success">{t("videoRecoveryPage.ready")}</StateChip>
                      </div>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-meta">
                        <dt className="text-ink-3">{t("reconstructionCard.version")}</dt>
                        <dd className="text-ink">
                          {reconstructionVersionLabel(
                            representationProfiles.data?.profiles.find(
                              (profile) => profile.id === reviewedReconstruction.selection.representationProfileId
                            )?.slots,
                            reviewedReconstruction.selection.slotKey
                          )}
                        </dd>
                        <dt className="text-ink-3">{t("reconstructionCard.target")}</dt>
                        <dd className="break-all text-ink">
                          {reconstructionTargetRoot(
                            reconstructionRoots.data?.rootFolders,
                            reviewedReconstruction.selection.rootFolderId
                          ) ?? t("reconstructionCard.targetUnknown")}
                        </dd>
                        <dt className="text-ink-3">{t("reconstructionCard.source")}</dt>
                        <dd className="break-all text-ink-2">{reviewedReconstruction.source.relativePath}</dd>
                      </dl>
                    </div>
                  </div>
                  <p className="text-meta text-ink-3">
                    {reviewedReconstruction.identity.aliases
                      .map((alias) => `${alias.provider.toUpperCase()} ${alias.value}`)
                      .join(" · ")}
                  </p>
                  {reviewedReconstruction.episode && (
                    <p className="text-ink-2">
                      S{String(reviewedReconstruction.episode.seasonNumber).padStart(2, "0")}E
                      {String(reviewedReconstruction.episode.episodeNumber).padStart(2, "0")} ·{" "}
                      {reviewedReconstruction.episode.title}
                    </p>
                  )}
                  {reviewedReconstruction.items && (
                    <div className="grid gap-1 border-t border-rule pt-2">
                      <p className="font-medium text-ink">
                        {t("videoRecoveryPage.episodes", { value: (reviewedReconstruction.seasonNumbers?.length ?? 0) > 1
                          ? t("residual.seasons_value0_2b36ce", { value0: reviewedReconstruction.seasonNumbers!.join(", ") })
                          : t("residual.season_value0_75d43c", { value0: reviewedReconstruction.seasonNumbers?.[0] ?? reviewedReconstruction.seasonNumber }), length: reviewedReconstruction.items.length })}</p>
                      {reviewedReconstruction.items.map((item) => (
                        <p key={item.source.relativePath} className="text-meta text-ink-2">
                          S{String(item.episode.seasonNumber).padStart(2, "0")}E
                          {String(item.episode.episodeNumber).padStart(2, "0")} · {item.episode.title}
                        </p>
                      ))}
                    </div>
                  )}
                  {/* OP113: hashes and NFO details fold under one heading; title and target stay on top */}
                  {Boolean(reviewedReconstruction.mediaSha256 ||
                    reviewedReconstruction.items?.length ||
                    reviewedReconstruction.nfoSha256 ||
                    reviewedReconstruction.seriesNfoSha256 ||
                    reviewedReconstruction.episodeNfoSha256) && (
                  <details className="border-t border-rule pt-2">
                    <summary className="cursor-pointer text-meta text-ink-3 hover:text-ink">
                      {t("videoRecoveryView.technicalEvidence")}
                    </summary>
                  {reviewedReconstruction.mediaSha256 && (
                    <p className="break-all font-mono text-meta text-ink-3">{t("videoRecoveryPage.mediaSha256", { mediaSha256: reviewedReconstruction.mediaSha256 })}
                    </p>
                  )}
                  {reviewedReconstruction.items?.map((item) => (
                    <p
                      key={item.source.relativePath}
                      className="break-all font-mono text-meta text-ink-3"
                    >{t("videoRecoveryPage.sESha256", { padStart: String(item.episode.seasonNumber).padStart(2, "0"), padStart2: String(item.episode.episodeNumber).padStart(2, "0"), title: item.episode.title, mediaSha256: item.mediaSha256 })}
                    </p>
                  ))}
                  {reviewedReconstruction.nfoSha256 && (
                    <p className="break-all font-mono text-meta text-ink-3">{t("videoRecoveryPage.movieNfoSha256", { nfoSha256: reviewedReconstruction.nfoSha256 })}
                    </p>
                  )}
                  {reviewedReconstruction.seriesNfoSha256 && (
                    <p className="break-all font-mono text-meta text-ink-3">{t("videoRecoveryPage.tvshowNfoSha256", { seriesNfoSha256: reviewedReconstruction.seriesNfoSha256 })}
                    </p>
                  )}
                  {reviewedReconstruction.episodeNfoSha256 && (
                    <p className="break-all font-mono text-meta text-ink-3">{t("videoRecoveryPage.episodeNfoSha256", { episodeNfoSha256: reviewedReconstruction.episodeNfoSha256 })}
                    </p>
                  )}
                  </details>
                  )}
                </div>
              )}

              {/* OP119: the reassurance right where the decision is made */}
              {reviewedReconstruction && (
                <p className="text-meta text-ink-2">{t("videoRecoveryView.filesStay")}</p>
              )}

              {/* OP110: two steps, named, with the current one in bold */}
              <p className="border-t border-rule pt-3 text-meta text-ink-3">
                <span className={reviewedReconstruction ? "" : "font-semibold text-ink"}>
                  {t("videoRecoveryView.step1")}
                </span>
                {" · "}
                <span className={reviewedReconstruction ? "font-semibold text-ink" : ""}>
                  {t("videoRecoveryView.step2")}
                </span>
              </p>
              {previewExpired && !reviewedReconstruction && (
                <p role="status" className="text-meta text-warning">{t("videoRecoveryView.previewExpired")}</p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={
                    !representationProfileId ||
                    !slotKey ||
                    reconstructionPreview.isPending ||
                    (workflow === "reconstruct-pack" &&
                      (packCandidateIds.length < 2 || packCandidateIds.length > 20))
                  }
                  onClick={() => reconstructionPreview.mutate()}
                >
                  {reconstructionPreview.isPending ? t("videoRecoveryPage.hashingEvidence") : t("videoRecoveryPage.previewReconstruction")}
                </Button>
                <Button
                  variant="primary"
                  disabled={reconstructionApply.isPending || planOnly || !reviewedReconstruction}
                  onClick={() => reconstructionApply.mutate()}
                  title={
                    planOnly
                      ? observeUnknown
                        ? t("videoRecoveryPage.runtimeModeNotConfirmedReconstruction")
                        : t("videoRecoveryPage.observeIsActiveReconstructionApply")
                      : undefined
                  }
                >
                  {reconstructionApply.isPending ? t("videoRecoveryPage.revalidating") : t("videoRecoveryPage.applyReconstruction")}
                </Button>
              </div>
              <p className="text-xs text-ink-3">{t("videoRecoveryPage.restoreRebuildRemainsBoundedAnd")}</p>
            </div>
          ) : (
            <div className="grid gap-4">
              <div className="border-l-2 border-info pl-3 text-xs">
                <p className="font-medium text-ink">{selectedCandidate.title}</p>
                <p className="mt-1 break-all font-mono text-meta text-ink-3">
                  {selectedCandidate.relativePath}
                </p>
                <p className="mt-1 text-ink-3">{t("videoRecoveryPage.mediaBytesStayExactlyWhere")}</p>
              </div>

              <div className="grid gap-2">
                <SectionLabel>{t("videoRecoveryPage.findExistingTarget")}</SectionLabel>
                <div className="flex gap-2">
                  <TextInput
                    value={targetQueryInput}
                    maxLength={160}
                    onChange={(event) => setTargetQueryInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        setTargetQuery(targetQueryInput.trim());
                        setTargetIds([]);
                      }
                    }}
                    aria-label={t("videoRecoveryPage.targetTitleSearch")}
                  />
                  <Button
                    onClick={() => {
                      setTargetQuery(targetQueryInput.trim());
                      setTargetIds([]);
                    }}
                  >{t("videoRecoveryPage.search")}</Button>
                </div>
              </div>

              {targets.isPending && (
                <p role="status" className="text-sm text-ink-3">{t("videoRecoveryPage.loadingRepresentations")}</p>
              )}
              {targets.isError && (
                <p role="alert" className="text-sm text-danger">
                  {targets.error.message}
                </p>
              )}
              {targets.data && (
                <div className="grid gap-2">
                  {(targets.data.targets ?? []).length === 0 && (
                    <EmptyState
                      title={t("videoRecoveryPage.noMatchingRepresentations")}
                      description={t("videoRecoveryPage.createOrRepairTheMedia")}
                    />
                  )}
                  <RecoveryTargetPicker
                    candidate={selectedCandidate}
                    targets={targets.data.targets ?? []}
                    selectedTargetIds={targetIds}
                    onChange={setTargetIds}
                  />
                </div>
              )}

              <div className="border-t border-rule pt-3">
                <Button
                  variant="primary"
                  disabled={
                    targetIds.length !== requiredRecoveryTargetCount(selectedCandidate) ||
                    bind.isPending ||
                    planOnly
                  }
                  onClick={() => bind.mutate()}
                  title={
                    planOnly
                      ? observeUnknown
                        ? t("videoRecoveryPage.runtimeModeNotConfirmedCanonical")
                        : t("videoRecoveryPage.observeIsActiveCanonicalBinding")
                      : undefined
                  }
                >
                  {bind.isPending ? t("videoRecoveryPage.revalidating") : t("videoRecoveryPage.restoreSelectedRepresentation")}
                </Button>
                <p className="mt-2 text-xs text-ink-3">{t("videoRecoveryPage.thisChangesMediarrInventoryOwnership")}</p>
              </div>
            </div>
          )}
        </Panel>
      </div>

      <SeriesFolderImport roots={roots.data?.roots ?? []} planOnly={planOnly} />
    </div>
  );
}


const REPORT_TONE = { applied: "success", skipped: "neutral", failed: "danger" } as const;

/** OP116: what the last apply did — restored, skipped (with why) and failed — until it is closed. */
function ApplyReportPanel({ report, onDismiss }: { report: RecoveryApplyReport; onDismiss: () => void }) {
  return (
    <section
      aria-label={t("recoveryReport.region")}
      className={`rounded-panel border px-4 py-3 text-sm ${report.failed > 0 ? "border-danger/50 bg-danger/10" : "border-rule bg-raised"}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium">{t("recoveryReport.title", { title: report.title })}</p>
          <p role="status" className="text-ink-2">{report.summary}</p>
        </div>
        <Button variant="ghost" onClick={onDismiss}>{t("recoveryReport.dismiss")}</Button>
      </div>
      <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto">
        {report.rows.map((row, index) => (
          <li key={`${row.label}-${index}`} className="flex flex-wrap items-baseline gap-2 text-meta">
            <StateChip tone={REPORT_TONE[row.result]}>{t(`recoveryReport.result.${row.result}`)}</StateChip>
            <span className="text-ink">{row.label}</span>
            {row.reason && <span className="break-words text-ink-3">{row.reason}</span>}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-meta text-ink-3">
        {report.nothingChanged ? t("recoveryReport.nothingChanged") : t("recoveryReport.mediaUntouched")}
      </p>
    </section>
  );
}
