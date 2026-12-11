import { TranscribeSubtitle } from "./TranscribeSubtitle.js";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SubtitleFramePreview } from "./SubtitleFramePreview.js";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  assertSubtitleFileScope,
  assertSubtitleTargetProfile,
  type SubtitleFileContext,
} from "../lib/subtitle-file-scope.js";
import { Button, EmptyState, SectionLabel, SelectInput, StateChip, TextInput } from "./ui/index.js";
import { JobFeedback } from "./JobFeedback.js";
import { UiIcon } from "./UiIcon.js";
import {
  SUBTITLE_TARGET_PAGE_SIZE,
  subtitleTargetPagination,
  type SubtitleTargetCursor,
} from "../lib/subtitle-target-page.js";
import {
  SUBTITLE_INVENTORY_PAGE_SIZE,
  SUBTITLE_INVENTORY_MAX_OFFSET,
  subtitleInventoryPagination,
} from "../lib/subtitle-inventory-page.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { subtitleNoticeText } from "../lib/subtitle-notice.js";
import { t } from "../i18n/messages.js";
import { SubtitleSyncCheck } from "./SubtitleSyncCheck.js";

interface Artifact {
  id: string;
  mediaFileAssetId: string;
  mediaPath: string;
  language: string;
  forced: boolean;
  hearingImpaired: boolean;
  kind: "embedded" | "external";
  origin: string;
  parentArtifactId: string | null;
  path: string | null;
  format: string | null;
  score: number | null;
  createdAt: string;
  representationSlot: string | null;
}

interface WantedTarget {
  mediaFileAssetId: string;
  mediaPath: string;
  mediaTitle: string;
  language: string;
  forced: "no" | "also" | "only";
  hearingImpaired: "no" | "also" | "only";
  minScore: number;
  cutoffScore: number;
  reason: string;
  existingScore: number | null;
}

interface SyncPreview {
  targetPath: string;
  cueCount: number;
  clampedCueCount: number;
  cues: { line: number; startMs: number; endMs: number; syncedStartMs: number; syncedEndMs: number; text?: string[] }[];
  /** VI059: absent on older servers */
  cueTextHidden?: boolean;
  backdropUrl?: string | null;
}

interface SearchCandidate {
  candidate: {
    provider: string;
    providerPriority: number;
    language: string;
    forced: boolean;
    hearingImpaired: boolean;
    releaseName: string;
    format: string | null;
    hashMatch: boolean;
    downloadRef: string;
  };
  score: number;
  explanation: { reason: string; points: number }[];
  eligible: boolean;
  rejection: string | null;
}

interface ProviderError {
  provider: string;
  error: string;
  throttledUntil: string | null;
}

interface TranslationProvider {
  id: string;
  name: string;
  enabled: boolean;
  health: { ok: boolean; detail: string } | null;
  lastError: string | null;
}

const MAX_OFFSET = 24 * 60 * 60 * 1000;
const fileName = (value: string) => value.split(/[\\/]/).pop() ?? value;
const mediaTitle = (value: string) => fileName(value).replace(/\.[^.]+$/, "");
const wantedKey = (value: WantedTarget) =>
  `${value.mediaFileAssetId}:${value.language}:${value.forced}:${value.hearingImpaired}`;
function offset(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed === 0 || Math.abs(parsed) > MAX_OFFSET)
    throw new Error(
      t("subtitleWorkbench.enterANonZeroWhole", { MAX_OFFSET, MAX_OFFSET2: MAX_OFFSET })
    );
  return parsed;
}

/** Manual inventory, timing preview and lineage-preserving subtitle transformations. */
export function SubtitleWorkbench({ mediaFileAssetId }: { mediaFileAssetId?: string } = {}) {
  return (
    <SubtitleWorkbenchContent key={mediaFileAssetId ?? "all"} mediaFileAssetId={mediaFileAssetId} />
  );
}

function SubtitleWorkbenchContent({ mediaFileAssetId }: { mediaFileAssetId: string | undefined }) {
  const qc = useQueryClient();
  const session = useSession();
  const [inventoryRequest, setInventoryRequest] = useState({ offset: 0, query: "" });
  const [inventoryDraft, setInventoryDraft] = useState("");
  const [targetProfileId, setTargetProfileId] = useState<string | undefined>();
  const [targetPage, setTargetPage] = useState<SubtitleTargetCursor>({
    fileOffset: 0,
    targetOffset: 0,
  });
  const [targetHistory, setTargetHistory] = useState<SubtitleTargetCursor[]>([]);
  const [targetQuery, setTargetQuery] = useState("");
  const [targetQueryDraft, setTargetQueryDraft] = useState("");
  const profiles = useQuery({
    queryKey: ["subtitle-profiles"],
    queryFn: () => api<{ profiles: { id: string; name: string }[] }>("/subtitles/profiles"),
    retry: false,
  });
  const scope =
    mediaFileAssetId === undefined
      ? ""
      : `&mediaFileAssetId=${encodeURIComponent(mediaFileAssetId)}`;
  const artifacts = useQuery({
    queryKey: ["subtitle-artifacts", mediaFileAssetId ?? "all", inventoryRequest],
    queryFn: async () => {
      const result = await api<{
        artifacts: Artifact[];
        file?: SubtitleFileContext;
        pagination: unknown;
      }>(
        `/subtitles/artifacts?limit=${SUBTITLE_INVENTORY_PAGE_SIZE}&offset=${inventoryRequest.offset}&q=${encodeURIComponent(inventoryRequest.query)}${scope}`
      );
      assertSubtitleFileScope(mediaFileAssetId, result.file, result.artifacts);
      if (result.artifacts.length > SUBTITLE_INVENTORY_PAGE_SIZE)
        throw new Error(t("subtitleWorkbench.subtitleInventoryExceedsTheRequested"));
      return {
        ...result,
        pagination: subtitleInventoryPagination(result.pagination, inventoryRequest.offset),
      };
    },
  });
  const wanted = useQuery({
    queryKey: [
      "subtitle-targets",
      mediaFileAssetId ?? "all",
      targetProfileId ?? "default",
      targetPage,
      targetQuery,
    ],
    queryFn: async () => {
      const result = await api<{
        profile: { id: string; name: string } | null;
        targets: WantedTarget[];
        notice?: string;
        noticeCode?: string;
        file?: SubtitleFileContext;
        pagination: unknown;
      }>(
        `/subtitles/targets?limit=${SUBTITLE_TARGET_PAGE_SIZE}&fileOffset=${targetPage.fileOffset}&targetOffset=${targetPage.targetOffset}&q=${encodeURIComponent(targetQuery)}${scope}${targetProfileId ? `&profileId=${encodeURIComponent(targetProfileId)}` : ""}`
      );
      assertSubtitleFileScope(mediaFileAssetId, result.file, result.targets);
      assertSubtitleTargetProfile(targetProfileId, result.profile);
      if (result.targets.length > SUBTITLE_TARGET_PAGE_SIZE)
        throw new Error(t("subtitleWorkbench.subtitleTargetsExceedTheRequested"));
      return { ...result, pagination: subtitleTargetPagination(result.pagination, targetPage) };
    },
  });
  const translationProviders = useQuery({
    queryKey: ["subtitle-translation-providers"],
    queryFn: () => api<{ providers: TranslationProvider[] }>("/subtitles/translation/providers"),
  });
  const observe = useObserveMode({ enabled: session.data?.user.role === "admin" });
  const canMutate =
    session.data?.user.role === "admin" &&
    observe.isSuccess &&
    !observe.data.observe &&
    !artifacts.isFetching &&
    !wanted.isFetching;
  const [selectedId, setSelectedId] = useState("");
  const [selectedWantedKey, setSelectedWantedKey] = useState("");
  const [offsetValue, setOffsetValue] = useState("1000");
  const [targetLanguage, setTargetLanguage] = useState("");
  const [translationProviderId, setTranslationProviderId] = useState("");
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [searchCandidates, setCandidates] = useState<SearchCandidate[]>([]);
  const [candidateRevision, setCandidateRevision] = useState<string | null>(null);
  const inventoryRevision = `${artifacts.dataUpdatedAt}:${wanted.dataUpdatedAt}`;
  const candidates = candidateRevision === inventoryRevision ? searchCandidates : [];
  const [searchProviderErrors, setProviderErrors] = useState<ProviderError[]>([]);
  const providerErrors = candidateRevision === inventoryRevision ? searchProviderErrors : [];
  const [job, setJob] = useState<{ id: string; label: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const selected = artifacts.data?.artifacts.find((item) => item.id === selectedId) ?? null;
  const selectedWanted =
    wanted.data?.targets.find((item) => wantedKey(item) === selectedWantedKey) ?? null;
  const searchTarget = selected ?? selectedWanted;
  const syncFormat = selected?.format ?? selected?.path?.split(".").pop() ?? "";
  const syncable =
    selected?.kind === "external" && ["srt", "vtt"].includes(syncFormat.toLowerCase());
  const enabledTranslationProviders =
    translationProviders.data?.providers.filter((provider) => provider.enabled) ?? [];
  const searchPayload = selected
    ? {
        mediaFileAssetId: selected.mediaFileAssetId,
        language: selected.language,
        forced: selected.forced ? ("only" as const) : ("no" as const),
        hearingImpaired: selected.hearingImpaired ? ("only" as const) : ("no" as const),
        minScore: 0,
        cutoffScore: 70,
        mediaTitle: mediaTitle(selected.mediaPath),
      }
    : selectedWanted
      ? {
          mediaFileAssetId: selectedWanted.mediaFileAssetId,
          language: selectedWanted.language,
          forced: selectedWanted.forced,
          hearingImpaired: selectedWanted.hearingImpaired,
          minScore: selectedWanted.minScore,
          cutoffScore: selectedWanted.cutoffScore,
          mediaTitle: selectedWanted.mediaTitle,
        }
      : null;

  const searchMutation = useMutation({
    mutationFn: async () => {
      if (!searchPayload)
        throw new Error(t("subtitleWorkbench.selectAnExistingArtifactOr"));
      const result = await api<{ candidates: SearchCandidate[]; providerErrors: ProviderError[] }>(
        "/subtitles/search",
        { method: "POST", body: JSON.stringify(searchPayload) }
      );
      return { ...result, inventoryRevision };
    },
    onSuccess: (result) => {
      setCandidateRevision(result.inventoryRevision);
      setCandidates(result.candidates);
      setProviderErrors(result.providerErrors);
      setError(null);
      setNotice(
        result.candidates.length
          ? t("residual.value0_provider_candidate_s_found_review_the_score_b_d92e9e", { value0: result.candidates.length })
          : t("residual.no_provider_candidates_found_review_provider_status__2ffe41")
      );
    },
    onError: (value: Error) => setError(value.message),
  });
  const placeMutation = useMutation({
    mutationFn: async (result: SearchCandidate) => {
      if (!searchPayload)
        throw new Error(t("subtitleWorkbench.selectAnExistingArtifactOr"));
      return api<{ jobId: string }>("/subtitles/place", {
        method: "POST",
        body: JSON.stringify({
          ...searchPayload,
          candidate: {
            provider: result.candidate.provider,
            downloadRef: result.candidate.downloadRef,
          },
        }),
      });
    },
    onSuccess: ({ jobId }) => {
      setJob({ id: jobId, label: t("subtitleWorkbench.providerSubtitlePlacement") });
      setNotice(t("residual.placement_queued_the_server_will_re_check_the_candid_573b17"));
      setError(null);
    },
    onError: (value: Error) => setError(value.message),
  });

  const previewMutation = useMutation({
    mutationFn: async () => {
      if (!selected || !syncable)
        throw new Error(t("subtitleWorkbench.selectAnExternalSrtOr"));
      const result = await api<SyncPreview>(
        `/subtitles/sync/preview?artifactId=${encodeURIComponent(selected.id)}&offsetMs=${offset(offsetValue)}`
      );
      return result;
    },
    onSuccess: (result) => {
      setPreview(result);
      setError(null);
      setNotice(t("residual.timing_preview_ready_no_file_was_changed_d98250"));
    },
    onError: (value: Error) => setError(value.message),
  });
  const syncMutation = useMutation({
    mutationFn: async () => {
      if (!selected || !syncable)
        throw new Error(t("subtitleWorkbench.selectAnExternalSrtOr"));
      return api<{ jobId: string }>("/subtitles/sync", {
        method: "POST",
        body: JSON.stringify({ artifactId: selected.id, offsetMs: offset(offsetValue) }),
      });
    },
    onSuccess: ({ jobId }) => {
      setJob({ id: jobId, label: t("subtitleWorkbench.subtitleSynchronization") });
      setNotice(t("residual.synchronization_queued_the_original_subtitle_remains_696006"));
      setError(null);
    },
    onError: (value: Error) => setError(value.message),
  });
  const extractMutation = useMutation({
    mutationFn: async () => {
      if (!selected || selected.kind !== "embedded")
        throw new Error(t("subtitleWorkbench.selectAnEmbeddedSubtitleStream"));
      return api<{ jobId: string }>("/subtitles/extract", {
        method: "POST",
        body: JSON.stringify({ artifactId: selected.id }),
      });
    },
    onSuccess: ({ jobId }) => {
      setJob({ id: jobId, label: t("subtitleWorkbench.embeddedSubtitleExtraction") });
      setNotice(t("residual.extraction_queued_the_embedded_stream_remains_the_so_04b4d1"));
      setError(null);
    },
    onError: (value: Error) => setError(value.message),
  });
  const translateMutation = useMutation({
    mutationFn: async () => {
      if (!canMutate) throw new Error(t("subtitleWorkbench.anAdministratorOutsideObserveMode"));
      if (!selected || !syncable)
        throw new Error(t("subtitleWorkbench.selectAnExternalSrtOr2"));
      const target = targetLanguage.trim().toLowerCase();
      if (!/^[a-z0-9]{2,8}(?:-[a-z0-9]{2,8})?$/i.test(target))
        throw new Error(t("subtitleWorkbench.enterASafeLanguageTag"));
      if (target === selected.language.trim().toLowerCase())
        throw new Error(t("subtitleWorkbench.translationTargetLanguageMustDiffer"));
      if (!translationProviderId) throw new Error(t("subtitleWorkbench.selectAnEnabledTranslationProvider"));
      return api<{ jobId: string }>("/subtitles/translate", {
        method: "POST",
        body: JSON.stringify({
          artifactId: selected.id,
          targetLanguage: target,
          providerId: translationProviderId,
        }),
      });
    },
    onSuccess: ({ jobId }) => {
      setJob({ id: jobId, label: t("subtitleWorkbench.subtitleTranslation") });
      setNotice(
        t("residual.translation_queued_only_cue_text_is_sent_to_the_sele_a2c777")
      );
      setError(null);
      void qc.invalidateQueries({ queryKey: ["subtitle-artifacts"] });
    },
    onError: (value: Error) => setError(value.message),
  });
  const busy =
    (mediaFileAssetId !== undefined && (artifacts.isFetching || wanted.isFetching)) ||
    previewMutation.isPending ||
    syncMutation.isPending ||
    extractMutation.isPending ||
    translateMutation.isPending ||
    searchMutation.isPending ||
    placeMutation.isPending;

  const clearSubtitleSelection = () => {
    setSelectedId("");
    setSelectedWantedKey("");
    setPreview(null);
    setCandidates([]);
    setProviderErrors([]);
    setError(null);
    setNotice(null);
  };
  const navigateInventory = (offset: number, query = inventoryRequest.query) => {
    if (busy || artifacts.isFetching || offset < 0 || offset > SUBTITLE_INVENTORY_MAX_OFFSET)
      return;
    clearSubtitleSelection();
    setInventoryRequest({ offset, query });
  };
  const navigateTargets = (next: SubtitleTargetCursor, previous = false) => {
    if (busy || wanted.isFetching) return;
    clearSubtitleSelection();
    setTargetHistory((history) => (previous ? history.slice(0, -1) : [...history, targetPage]));
    setTargetPage(next);
  };
  // Search/navigation and durable job feedback remain mounted for empty and failed pages.
  const withJobFeedback = (content: ReactNode) => (
    <div>
      <label className="mt-4 grid min-w-0 gap-1 text-xs text-ink-3">{t("subtitleWorkbench.missingTargetLanguageProfile")}<SelectInput
          value={targetProfileId ?? ""}
          disabled={busy || profiles.isFetching}
          onChange={(event) => {
            if (busy) return;
            clearSubtitleSelection();
            setTargetPage({ fileOffset: 0, targetOffset: 0 });
            setTargetHistory([]);
            setTargetProfileId(event.target.value || undefined);
          }}
        >
          <option value="">{t("subtitleWorkbench.defaultLanguageProfile")}</option>
          {targetProfileId &&
            !profiles.data?.profiles.some((profile) => profile.id === targetProfileId) && (
              <option value={targetProfileId}>{t("subtitleWorkbench.unavailableProfile")}</option>
            )}
          {profiles.data?.profiles.map((profile) => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </SelectInput>
      </label>
      {profiles.isError && (
        <div role="alert" className="mt-2 flex items-center gap-2 text-xs text-danger">{t("subtitleWorkbench.couldNotLoadLanguageProfiles")}<Button
            aria-label={t("subtitleWorkbench.retryLanguageProfiles")}
            title={t("subtitleWorkbench.retryLanguageProfiles")}
            onClick={() => void profiles.refetch()}
            disabled={profiles.isFetching}
          >
            <UiIcon name="refresh" />
          </Button>
        </div>
      )}
      <form
        aria-label={t("subtitleWorkbench.missingSubtitleTargetNavigation")}
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || wanted.isFetching) return;
          clearSubtitleSelection();
          setTargetPage({ fileOffset: 0, targetOffset: 0 });
          setTargetHistory([]);
          setTargetQuery(targetQueryDraft.trim());
        }}
      >
        <div className="flex min-w-[min(100%,15rem)] flex-1 items-end gap-2">
          <label className="grid min-w-0 flex-1 gap-1 text-xs text-ink-3">{t("subtitleWorkbench.searchMissingTargetMediaPaths")}<TextInput
              value={targetQueryDraft}
              maxLength={200}
              disabled={busy}
              onChange={(event) => setTargetQueryDraft(event.target.value)}
            />
          </label>
          <Button
            type="submit"
            aria-label={t("subtitleWorkbench.searchMissingSubtitleTargets")}
            title={t("subtitleWorkbench.searchMissingSubtitleTargets")}
            disabled={busy || wanted.isFetching}
          >
            <UiIcon name="search" />
          </Button>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            aria-label={t("subtitleWorkbench.previousMissingTargetPage")}
            title={t("subtitleWorkbench.previousMissingTargetPage")}
            disabled={busy || wanted.isFetching || targetHistory.length === 0}
            onClick={() => {
              const previous = targetHistory.at(-1);
              if (previous) navigateTargets(previous, true);
            }}
          >
            <UiIcon name="chevron_left" />
          </Button>
          <output
            aria-label={t("subtitleWorkbench.missingSubtitleTargetRange")}
            className="w-[10ch] text-center text-xs text-ink-3"
          >
            {wanted.data?.targets.length ?? 0}{" "}
            {wanted.data?.targets.length === 1 ? t("subtitleWorkbench.target") : t("subtitleWorkbench.targets")}
          </output>
          <Button
            aria-label={t("subtitleWorkbench.nextMissingTargetPage")}
            title={t("subtitleWorkbench.nextMissingTargetPage")}
            disabled={busy || wanted.isFetching || wanted.isError || !wanted.data?.pagination.next}
            onClick={() => {
              const next = wanted.data?.pagination.next;
              if (next) navigateTargets(next);
            }}
          >
            <UiIcon name="chevron_right" />
          </Button>
        </div>
      </form>
      {wanted.data?.pagination.bounded && (
        <p role="status" className="mt-2 text-xs text-ink-2">{t("subtitleWorkbench.targetInspectionLimitReached")}</p>
      )}
      <form
        className="mt-4 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          navigateInventory(0, inventoryDraft.trim());
        }}
      >
        <div className="flex min-w-[min(100%,15rem)] flex-1 items-end gap-2">
          <label className="grid min-w-0 flex-1 gap-1 text-xs text-ink-3">{t("subtitleWorkbench.searchSubtitleInventory")}<TextInput
              value={inventoryDraft}
              maxLength={200}
              disabled={busy}
              onChange={(event) => setInventoryDraft(event.target.value)}
            />
          </label>
          <Button
            type="submit"
            aria-label={t("subtitleWorkbench.searchSubtitleInventory")}
            title={t("subtitleWorkbench.searchSubtitleInventory")}
            disabled={busy || artifacts.isFetching}
          >
            <UiIcon name="search" />
          </Button>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            aria-label={t("subtitleWorkbench.previousSubtitlePage")}
            title={t("subtitleWorkbench.previousSubtitlePage")}
            disabled={busy || artifacts.isFetching || inventoryRequest.offset === 0}
            onClick={() =>
              navigateInventory(Math.max(0, inventoryRequest.offset - SUBTITLE_INVENTORY_PAGE_SIZE))
            }
          >
            <UiIcon name="chevron_left" />
          </Button>
          <output
            className="w-[15ch] text-center text-xs text-ink-3"
            aria-label={t("subtitleWorkbench.subtitleInventoryRange")}
          >
            {artifacts.data?.artifacts.length
              ? `${inventoryRequest.offset + 1}-${inventoryRequest.offset + artifacts.data.artifacts.length}`
              : "0"}
          </output>
          <Button
            aria-label={t("subtitleWorkbench.nextSubtitlePage")}
            title={t("subtitleWorkbench.nextSubtitlePage")}
            disabled={
              busy ||
              artifacts.isFetching ||
              artifacts.isError ||
              !artifacts.data?.pagination.hasMore ||
              inventoryRequest.offset + SUBTITLE_INVENTORY_PAGE_SIZE > SUBTITLE_INVENTORY_MAX_OFFSET
            }
            onClick={() =>
              navigateInventory(inventoryRequest.offset + SUBTITLE_INVENTORY_PAGE_SIZE)
            }
          >
            <UiIcon name="chevron_right" />
          </Button>
        </div>
      </form>
      {content}
      {job && (
        <JobFeedback
          jobId={job.id}
          label={job.label}
          refreshKey="subtitle-artifacts"
          secondRefreshKey="subtitle-targets"
        />
      )}
    </div>
  );

  if (artifacts.isPending || wanted.isPending)
    return withJobFeedback(
      <p role="status" className="mt-4 text-sm text-ink-3">{t("subtitleWorkbench.loadingSubtitleInventory")}</p>
    );
  if (artifacts.isError)
    return withJobFeedback(
      <div className="mt-4 space-y-2 text-sm" role="alert">
        <p className="text-danger">{t("subtitleWorkbench.couldNotLoadSubtitleInventory", { message: (artifacts.error as Error).message })}
        </p>
        <Button disabled={artifacts.isFetching} onClick={() => void artifacts.refetch()}>
          {artifacts.isFetching ? t("subtitleWorkbench.retryingInventory") : t("subtitleWorkbench.retrySubtitleInventory")}
        </Button>
      </div>
    );
  if (wanted.isError)
    return withJobFeedback(
      <div className="mt-4 space-y-2 text-sm" role="alert">
        <p className="text-danger">{t("subtitleWorkbench.couldNotLoadMissingSubtitle", { message: (wanted.error as Error).message })}
        </p>
        <Button disabled={wanted.isFetching} onClick={() => void wanted.refetch()}>
          {wanted.isFetching ? t("subtitleWorkbench.retryingTargets") : t("subtitleWorkbench.retryMissingSubtitleTargets")}
        </Button>
      </div>
    );
  if (!artifacts.data?.artifacts.length && !wanted.data?.targets.length)
    return withJobFeedback(
      <div className="mt-4 space-y-3">
        <div>
          <h3 className="break-all font-semibold">
            {artifacts.data?.file
              ? fileName(artifacts.data.file.path)
              : t("subtitleWorkbench.manualSubtitleWorkbench")}
          </h3>
          {mediaFileAssetId === undefined && (
            <p className="mt-1 text-sm text-ink-3">{t("subtitleWorkbench.inspectInventorySearchProvidersAnd")}</p>
          )}
        </div>
        <EmptyState
          title={
            wanted.data?.pagination.next || wanted.data?.pagination.bounded
              ? t("subtitleWorkbench.noTargetsInThisPage")
              : t("subtitleWorkbench.noSubtitleTargets")
          }
          description={
            targetQuery || inventoryRequest.query
              ? t("subtitleWorkbench.noMatchingEntriesInThis")
              : (subtitleNoticeText(wanted.data?.noticeCode) ??
                t("subtitleWorkbench.runASubtitleSweepOr"))
          }
        />
        <Button
          disabled={artifacts.isFetching || wanted.isFetching}
          onClick={() => {
            void artifacts.refetch();
            void wanted.refetch();
          }}
        >{t("subtitleWorkbench.refreshInventory")}</Button>
      </div>
    );

  return withJobFeedback(
    <div className="mt-4 space-y-4">
      {mediaFileAssetId !== undefined && (artifacts.isFetching || wanted.isFetching) && (
        <p role="status" className="text-sm text-ink-3">{t("subtitleWorkbench.checkingCurrentMediaFile")}</p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="break-all font-semibold">
            {artifacts.data?.file
              ? fileName(artifacts.data.file.path)
              : t("subtitleWorkbench.manualSubtitleWorkbench")}
          </h3>
          {mediaFileAssetId === undefined && (
            <p className="mt-1 text-sm text-ink-3">{t("subtitleWorkbench.inspectAnExistingArtifactOr")}</p>
          )}
        </div>
        <Button
          disabled={artifacts.isFetching || wanted.isFetching || busy}
          onClick={() => {
            void artifacts.refetch();
            void wanted.refetch();
          }}
        >{t("subtitleWorkbench.refreshInventory")}</Button>
      </div>
      {subtitleNoticeText(wanted.data?.noticeCode) && (
        <p role="status" className="text-sm text-ink-2">
          {subtitleNoticeText(wanted.data?.noticeCode)}
        </p>
      )}
      <label className="block">
        <SectionLabel>{t("subtitleWorkbench.activeSubtitleArtifact")}</SectionLabel>
        <SelectInput
          className="mt-1 w-full"
          value={selectedId}
          disabled={busy}
          onChange={(event) => {
            setSelectedId(event.target.value);
            setSelectedWantedKey("");
            setPreview(null);
            setCandidates([]);
            setProviderErrors([]);
            setError(null);
            setNotice(null);
          }}
        >
          <option value="">{t("subtitleWorkbench.selectASubtitleArtifact")}</option>
          {artifacts.data.artifacts.map((item) => (
            <option key={item.id} value={item.id}>
              {fileName(item.mediaPath)} · {item.language} · {item.kind} · {item.origin}
              {item.representationSlot ? ` · ${item.representationSlot}` : ""}
            </option>
          ))}
        </SelectInput>
      </label>
      {wanted.data?.targets.length ? (
        <label className="block">
          <SectionLabel>{t("subtitleWorkbench.missingSubtitleTarget")}</SectionLabel>
          <SelectInput
            className="mt-1 w-full"
            value={selectedWantedKey}
            disabled={busy}
            onChange={(event) => {
              setSelectedWantedKey(event.target.value);
              setSelectedId("");
              setPreview(null);
              setCandidates([]);
              setProviderErrors([]);
              setError(null);
              setNotice(null);
            }}
          >
            <option value="">{t("subtitleWorkbench.selectAMissingSubtitleRequirement")}</option>
            {wanted.data.targets.map((item) => (
              <option key={wantedKey(item)} value={wantedKey(item)}>
                {fileName(item.mediaPath)} · {item.language} · {item.forced}/{item.hearingImpaired}
              </option>
            ))}
          </SelectInput>
          <p className="mt-1 text-xs text-ink-3">{t("subtitleWorkbench.theseTargetsComeFromThe")}</p>
        </label>
      ) : null}
      {selected && (
        <div className="rounded-control border border-rule bg-interactive p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <StateChip tone={selected.kind === "embedded" ? "info" : "success"}>
              {selected.kind}
            </StateChip>
            <StateChip tone="neutral">{selected.origin}</StateChip>
            <span className="text-ink-2">
              {selected.language}
              {selected.forced ? t("subtitleWorkbench.forced") : ""}
              {selected.hearingImpaired ? t("subtitleWorkbench.hiSdh") : ""}
            </span>
            {selected.representationSlot && (
              <span className="text-ink-3">{t("subtitleWorkbench.representation", { representationSlot: selected.representationSlot })}</span>
            )}
          </div>
          <p className="mt-2 break-all font-mono text-meta text-ink-3">
            {selected.path ?? selected.mediaPath}
          </p>
          {selected.parentArtifactId && (
            <p className="mt-1 text-xs text-ink-3">{t("subtitleWorkbench.lineageParent", { parentArtifactId: selected.parentArtifactId })}</p>
          )}
        </div>
      )}
      {selectedWanted && (
        <div className="rounded-control border border-warning/40 bg-interactive p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <StateChip tone="warning">{t("subtitleWorkbench.wanted")}</StateChip>
            <span className="text-ink-2">
              {t("subtitleWorkbench.forcedHiSdh", { language: selectedWanted.language, forced: selectedWanted.forced, hearingImpaired: selectedWanted.hearingImpaired })}
            </span>
            {selectedWanted.existingScore !== null && (
              <span className="text-ink-3">{t("subtitleWorkbench.existingScore", { existingScore: selectedWanted.existingScore })}</span>
            )}
          </div>
          <p className="mt-2 break-all font-mono text-meta text-ink-3">
            {selectedWanted.mediaPath}
          </p>
          <p className="mt-1 text-xs text-ink-3">{selectedWanted.reason}</p>
        </div>
      )}
      <div className="rounded-control border border-rule bg-interactive p-3">
        <div>
          <SectionLabel>{t("subtitleWorkbench.translateSubtitle")}</SectionLabel>
          <p className="mt-1 text-xs text-ink-3">{t("subtitleWorkbench.onlyDialogueLinesLeaveMediarr")}</p>
        </div>
        {!selected ? (
          <p className="mt-3 text-sm text-ink-3">{t("subtitleWorkbench.selectASubtitleArtifactTo")}</p>
        ) : !syncable ? (
          <p className="mt-3 text-sm text-ink-3">
            {selected.kind === "embedded"
              ? t("subtitleWorkbench.extractThisEmbeddedStreamFirst")
              : t("subtitleWorkbench.translationCurrentlySupportsExternalSrt")}
          </p>
        ) : translationProviders.isPending ? (
          <p className="mt-3 text-sm text-ink-3" role="status">{t("subtitleWorkbench.loadingTranslationEndpoints")}</p>
        ) : translationProviders.isError ? (
          <p className="mt-3 text-sm text-danger" role="alert">{t("subtitleWorkbench.couldNotLoadTranslationEndpoints", { message: (translationProviders.error as Error).message })}
          </p>
        ) : enabledTranslationProviders.length === 0 ? (
          <p className="mt-3 text-sm text-ink-3">{t("subtitleWorkbench.noEnabledTranslationEndpointIs")}</p>
        ) : (
          <form
            className="mt-3 grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
            onSubmit={(event) => {
              event.preventDefault();
              setError(null);
              translateMutation.mutate();
            }}
          >
            <label className="block">{t("subtitleWorkbench.targetLanguage")}<TextInput
                className="mt-1 w-full"
                value={targetLanguage}
                maxLength={17}
                placeholder={t("subtitleWorkbench.nlOrPtBr")}
                disabled={busy}
                onChange={(event) => setTargetLanguage(event.target.value)}
              />
            </label>
            <label className="block">{t("subtitleWorkbench.translationEndpoint")}<SelectInput
                className="mt-1 w-full"
                value={translationProviderId}
                disabled={busy}
                onChange={(event) => setTranslationProviderId(event.target.value)}
              >
                <option value="">{t("subtitleWorkbench.selectAnEnabledEndpoint")}</option>
                {enabledTranslationProviders.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name}
                    {provider.health?.ok === false ? t("subtitleWorkbench.needsAttention") : ""}
                  </option>
                ))}
              </SelectInput>
            </label>
            <Button
              type="submit"
              variant="primary"
              disabled={!canMutate || busy || !targetLanguage.trim() || !translationProviderId}
            >
              {translateMutation.isPending ? t("subtitleWorkbench.queueingTranslation") : t("subtitleWorkbench.queueTranslation")}
            </Button>
          </form>
        )}
        {!canMutate && selected && syncable && (
          <p className="mt-3 text-xs text-ink-3">{t("subtitleWorkbench.anAdministratorMustLeaveObserve")}</p>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-end">
        <label>{t("subtitleWorkbench.timingOffsetMilliseconds")}<TextInput
            value={offsetValue}
            inputMode="numeric"
            onChange={(event) => setOffsetValue(event.target.value)}
          />
        </label>
        <Button
          disabled={!syncable || busy}
          onClick={() => {
            setError(null);
            previewMutation.mutate();
          }}
        >{t("subtitleWorkbench.previewTiming")}</Button>
        <Button
          variant="primary"
          disabled={!syncable || !canMutate || busy}
          onClick={() => {
            setError(null);
            syncMutation.mutate();
          }}
        >{t("subtitleWorkbench.queueSync")}</Button>
      </div>
      {/* FE111: offset from the speech-to-text subtitle of the same file (read-only check) */}
      {selected && syncable && (
        <SubtitleSyncCheck
          key={selected.id}
          artifactId={selected.id}
          disabled={busy}
          onUseOffset={(value) => setOffsetValue(String(value))}
        />
      )}
      <div className="rounded-control border border-rule bg-interactive p-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <SectionLabel>{t("subtitleWorkbench.manualProviderCandidates")}</SectionLabel>
            <p className="mt-1 text-xs text-ink-3">{t("subtitleWorkbench.searchTheEnabledProvidersFor")}</p>
          </div>
          <Button
            disabled={!searchTarget || busy}
            onClick={() => {
              setError(null);
              searchMutation.mutate();
            }}
          >
            {searchMutation.isPending ? t("subtitleWorkbench.searchingProviders") : t("subtitleWorkbench.searchProviders")}
          </Button>
        </div>
        {providerErrors.length > 0 && (
          <div className="mt-3 space-y-1 text-xs text-warning" role="status">
            {providerErrors.map((item) => (
              <p key={`${item.provider}-${item.error}`}>
                {item.provider}: {item.error}
                {item.throttledUntil ? t("subtitleWorkbench.retryAfter", { throttledUntil: item.throttledUntil }) : ""}
              </p>
            ))}
          </div>
        )}
        {searchMutation.isSuccess &&
          candidateRevision === inventoryRevision &&
          candidates.length === 0 && (
            <p className="mt-3 text-xs text-ink-3" role="status">{t("subtitleWorkbench.noCandidatesMatchedTheSelected")}</p>
          )}
        {candidates.length > 0 && (
          <div className="mt-3 space-y-2">
            {candidates.slice(0, 20).map((result, index) => (
              <div
                key={`${result.candidate.provider}-${result.candidate.downloadRef}-${index}`}
                className="rounded-control border border-rule bg-canvas p-3 text-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <StateChip tone={result.eligible ? "success" : "warning"}>{t("subtitleWorkbench.score", { score: result.score })}
                    </StateChip>
                    <span className="font-medium">{result.candidate.provider}</span>
                    <span className="text-ink-3">{result.candidate.releaseName}</span>
                    {result.candidate.hashMatch && <StateChip tone="info">{t("subtitleWorkbench.hashMatch")}</StateChip>}
                  </div>
                  <Button
                    variant="primary"
                    disabled={!result.eligible || !canMutate || busy}
                    onClick={() => {
                      setError(null);
                      placeMutation.mutate(result);
                    }}
                  >{t("subtitleWorkbench.queuePlacement")}</Button>
                </div>
                <p className="mt-1 text-xs text-ink-3">
                  {result.candidate.language} · {result.candidate.format ?? t("subtitleWorkbench.unknownFormat")}
                  {result.candidate.forced ? t("subtitleWorkbench.forced") : ""}
                  {result.candidate.hearingImpaired ? t("subtitleWorkbench.hiSdh") : ""}
                </p>
                {result.explanation.length > 0 && (
                  <p className="mt-1 text-xs text-ink-3">
                    {result.explanation
                      .map((item) => `${item.reason} (+${item.points})`)
                      .join(" · ")}
                  </p>
                )}
                {result.rejection && <p className="mt-1 text-xs text-danger">{result.rejection}</p>}
              </div>
            ))}
          </div>
        )}
        {!canMutate && candidates.length > 0 && (
          <p className="mt-2 text-xs text-ink-3">{t("subtitleWorkbench.searchResultsAreVisibleTo")}</p>
        )}
      </div>
      {mediaFileAssetId && (
        <TranscribeSubtitle mediaFileAssetId={mediaFileAssetId} disabled={!canMutate || busy} />
      )}
      {selected?.kind === "embedded" && selected.format === "bitmap" && (
        <div className="space-y-2">
          <p className="text-xs text-ink-3">{t("subtitleWorkbench.thisEmbeddedSubtitleIsImage")}</p>
          <Button
            disabled={!canMutate || busy}
            onClick={() => {
              setError(null);
              extractMutation.mutate();
            }}
          >
            {extractMutation.isPending ? t("subtitleWorkbench.queueingOcr") : t("subtitleWorkbench.convertToTextWithOcr")}
          </Button>
        </div>
      )}
      {selected?.kind === "embedded" && selected.format !== "bitmap" && (
        <Button
          disabled={!canMutate || busy}
          onClick={() => {
            setError(null);
            extractMutation.mutate();
          }}
        >
          {extractMutation.isPending ? t("subtitleWorkbench.queueingExtraction") : t("subtitleWorkbench.queueEmbeddedExtraction")}
        </Button>
      )}
      {!canMutate && (
        <p className="text-xs text-ink-3">{t("subtitleWorkbench.observePermitsInventoryAndPreview")}</p>
      )}
      {preview && (
        <div className="border-l-2 border-info pl-3 text-sm" role="status">
          <p>
            <strong>{t("subtitleWorkbench.preview")}</strong>{t("subtitleWorkbench.cuesClampedToZero", { cueCount: preview.cueCount, clampedCueCount: preview.clampedCueCount })}</p>
          <p className="mt-1 break-all text-xs text-ink-3">{t("subtitleWorkbench.output", { fileName: fileName(preview.targetPath) })}
          </p>
          {preview.cues[0] && (
            <p className="mt-1 text-xs text-ink-3">{t("subtitleWorkbench.firstCueMsMs", { startMs: preview.cues[0].startMs, endMs: preview.cues[0].endMs, syncedStartMs: preview.cues[0].syncedStartMs, syncedEndMs: preview.cues[0].syncedEndMs })}</p>
          )}
          {preview.cueTextHidden !== undefined && (
            <SubtitleFramePreview
              key={preview.targetPath}
              cues={preview.cues}
              backdropUrl={preview.backdropUrl ?? null}
              textHidden={preview.cueTextHidden}
            />
          )}
        </div>
      )}
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="text-sm" role="status">
          {notice}
        </p>
      )}
      <p className="text-xs text-ink-3">{t("subtitleWorkbench.syncAndTranslationSupportSrt")}</p>
      <div className="space-y-1 text-xs text-ink-3">
        {artifacts.data.artifacts.slice(0, 6).map((item) => (
          <p key={item.id}>
            {fileName(item.mediaPath)} · {item.language} · {item.kind} · {item.origin}
          </p>
        ))}
      </div>
      <Button
        variant="ghost"
        disabled={artifacts.isFetching || wanted.isFetching}
        onClick={() => {
          void qc.invalidateQueries({ queryKey: ["subtitle-targets"] });
          void wanted.refetch();
          void artifacts.refetch();
        }}
      >{t("subtitleWorkbench.reconcileAfterAJob")}</Button>
    </div>
  );
}
