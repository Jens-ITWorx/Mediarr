import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDateTime, formatBytes, formatNumber } from "../lib/format.js";
import { UiIcon } from "./UiIcon.js";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { libraryMetadataRefreshTargets } from "../lib/edit-library-metadata.js";
import {
  buildRenameApplyPayload,
  canCancelRenameOperation,
  canOfferRenameResume,
  canReviewRenameRow,
  canRecoverRenameOperation,
  canRunRenameMutation,
  isPendingRenameOperation,
  isOriginalRenamePlanReviewable,
  isRenameReviewCurrent,
  renameOperationsPath,
  renameReviewPath,
  parseMusicRenameQueued,
  type RenameOperation,
  type RenameOperationsResult,
  type RenameReviewResult,
} from "../lib/rename-actions.js";
import { pathDiff } from "../lib/path-diff.js";
import { JobFeedback } from "./JobFeedback.js";
import { Button, QueryErrorState, StateChip } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { MusicRenameBatch } from "./MusicRenameBatch.js";
import { MusicOrganize } from "./MusicOrganize.js";
import {
  RUNTIME_STATE_POLL_MS,
  RUNTIME_STATE_STALE_MS,
  useObserveMode,
} from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

export type RenamePreviewStatus = "ready" | "unchanged" | "needs_review";

export interface RenamePreviewCompanion {
  currentPath: string;
  proposedPath: string | null;
  kind: string;
  status: RenamePreviewStatus | "preserved";
  language: string | null;
  forced: boolean;
  hearingImpaired: boolean;
  artifactIds: string[];
  warnings: string[];
}

export interface RenamePreviewRow {
  fileAssetId: string;
  currentPath: string;
  proposedPath: string | null;
  status: RenamePreviewStatus;
  representation: string | null;
  quality: string | null;
  releaseGroup: string | null;
  warnings: string[];
  companions?: RenamePreviewCompanion[];
  companionsTruncated?: boolean;
}

export interface RenamePreviewResult {
  resourceRef: string;
  previewOnly: true;
  totalFiles: number;
  rows: RenamePreviewRow[];
  truncated: boolean;
}

export function renamePreviewPath(resourceRef: string): string {
  return `/library/rename-preview?resourceRef=${encodeURIComponent(resourceRef)}`;
}

interface RuntimeModeResponse {
  semantics?: { mode?: unknown; allowsDestructive?: unknown };
}

interface MutationScope {
  resourceRef: string;
  previewUpdatedAt: number;
  fileAssetId: string;
  actorId?: string;
  epoch?: number;
  connectivity?: number;
}

interface ApplyVariables extends MutationScope {
  token: string;
  reviewed?: RenameReviewResult;
}

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

interface OperationVariables extends MutationScope {
  planId: string;
}

interface RenameJob {
  resourceRef: string;
  jobId: string;
  label: string;
}

interface RenameFeedback {
  resourceRef: string;
  previewUpdatedAt: number;
  kind: "success" | "error";
  message: string;
}

function operationError(error: RenameOperation["error"]): string | null {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") return error.message ?? JSON.stringify(error);
  return null;
}

function operationTimestamp(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : formatDateTime(parsed.toISOString());
}

function ReviewStateChip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-control border border-warning bg-warning/10 px-1.5 py-0.5 text-label leading-3 uppercase tracking-label text-ink">
      <span aria-hidden="true">● </span>
      {children}
    </span>
  );
}

function state(row: { status: RenamePreviewStatus | "preserved" }) {
  if (row.status === "ready") return <StateChip tone="info">{t("previewRename.willRename")}</StateChip>;
  if (row.status === "unchanged") return <StateChip tone="success">{t("previewRename.alreadyCorrect")}</StateChip>;
  if (row.status === "preserved") return <StateChip tone="neutral">{t("previewRename.preserved")}</StateChip>;
  return <ReviewStateChip>{t("previewRename.needsReview")}</ReviewStateChip>;
}

export function PreviewRename({
  resourceRef,
  title,
  initiallyOpen = false,
  onClose,
  detailReady,
}: {
  resourceRef: string;
  title: string;
  initiallyOpen?: boolean;
  onClose?: () => void;
  detailReady?: () => boolean;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(initiallyOpen);
  const music = resourceRef.startsWith("album:");
  const [batchResource, setBatchResource] = useState<string | null>(null);
  const [organizeResource, setOrganizeResource] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const batchOpen = music && batchResource === resourceRef;
  const [selection, setSelection] = useState<MutationScope | null>(null);
  const [confirmedReviewKey, setConfirmedReviewKey] = useState<string | null>(null);
  const [confirmedResumePlanKey, setConfirmedResumePlanKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<RenameFeedback | null>(null);
  const [job, setJob] = useState<RenameJob | null>(null);
  const session = useSession();
  const online = useSyncExternalStore(subscribeOnline, isOnline, () => true);
  const applyEpoch = useRef(1);
  const connectivity = useRef(1);
  const pendingApply = useRef<MutationScope | null>(null);
  const applySubmitted = useRef(false);
  const confirmedIntent = useRef<{
    key: string;
    actorId: string;
    epoch: number;
    connectivity: number;
  } | null>(null);
  const isAdmin = session.isSuccess && !session.isFetching && session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: open && isAdmin });
  const mode = useQuery({
    queryKey: ["ops-mode"],
    queryFn: () => api<RuntimeModeResponse>("/operations/mode"),
    enabled: open && isAdmin,
    // The gate below relies on freshness (`isStale`), so this read carries the shared window.
    staleTime: RUNTIME_STATE_STALE_MS,
    refetchInterval: open ? RUNTIME_STATE_POLL_MS : false,
  });
  const preview = useQuery({
    queryKey: ["rename-preview", resourceRef],
    queryFn: ({ signal }) => api<RenamePreviewResult>(renamePreviewPath(resourceRef), { signal }),
    enabled: open,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  const currentPreview = preview.data?.resourceRef === resourceRef ? preview.data : null;
  const rows = currentPreview?.rows ?? [];
  const selectedFileAssetIdCandidate =
    selection?.resourceRef === resourceRef && selection.previewUpdatedAt === preview.dataUpdatedAt
      ? selection.fileAssetId
      : null;
  const selectedRowCandidate = rows.find((row) => row.fileAssetId === selectedFileAssetIdCandidate);
  const selectedFileAssetId =
    preview.isSuccess &&
    !preview.isFetching &&
    currentPreview &&
    selectedRowCandidate &&
    canReviewRenameRow(currentPreview.truncated, selectedRowCandidate)
      ? selectedFileAssetIdCandidate
      : null;
  const selectedRow = rows.find((row) => row.fileAssetId === selectedFileAssetId);
  const review = useQuery({
    queryKey: ["rename-review", resourceRef, selectedFileAssetId, preview.dataUpdatedAt],
    queryFn: ({ signal }) => {
      if (!selectedFileAssetId) throw new Error(t("previewRename.selectAReadyRowBefore"));
      return api<RenameReviewResult>(renameReviewPath(resourceRef, selectedFileAssetId), {
        signal,
      });
    },
    enabled:
      open &&
      preview.isSuccess &&
      !preview.isFetching &&
      Boolean(
        selectedRow && currentPreview && canReviewRenameRow(currentPreview.truncated, selectedRow)
      ),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const operations = useQuery({
    queryKey: ["rename-operations", resourceRef],
    queryFn: ({ signal }) =>
      api<RenameOperationsResult>(renameOperationsPath(resourceRef), { signal }),
    enabled: open && Boolean(resourceRef),
    refetchInterval: (query) =>
      query.state.data?.operations.some((operation) => isPendingRenameOperation(operation.status))
        ? 2000
        : false,
  });

  const semantics = mode.data?.semantics;
  const canMutate =
    open &&
    session.isSuccess &&
    !session.isFetching &&
    observe.isSuccess &&
    !observe.isStale &&
    mode.isSuccess &&
    !mode.isStale &&
    canRunRenameMutation(session.data?.user.role, observe.data?.observe, semantics);

  const authorityScope = JSON.stringify([
    resourceRef,
    open,
    session.data?.user.id,
    session.data?.user.role,
    session.isError,
    observe.data?.observe,
    semantics?.mode,
    semantics?.allowsDestructive,
  ]);
  const applyAuthority = useRef(authorityScope);
  if (applyAuthority.current !== authorityScope) {
    applyAuthority.current = authorityScope;
    applyEpoch.current++;
    confirmedIntent.current = null;
  }

  const viewRef = useRef({
    open,
    resourceRef,
    previewUpdatedAt: preview.dataUpdatedAt,
    previewFetching: preview.isFetching,
    detailReady,
    actorId: session.data?.user.id,
  });
  viewRef.current = {
    open,
    resourceRef,
    previewUpdatedAt: preview.dataUpdatedAt,
    previewFetching: preview.isFetching,
    detailReady,
    actorId: session.data?.user.id,
  };
  useLayoutEffect(() => {
    const stop = onlineManager.subscribe(() => {
      connectivity.current++;
      confirmedIntent.current = null;
      setConfirmedReviewKey(null);
    });
    return () => {
      viewRef.current.open = false;
      applyEpoch.current++;
      stop();
    };
  }, []);
  const parentCurrent = () => viewRef.current.detailReady?.() !== false;
  const isCurrentScope = (scope: MutationScope) => {
    const current = viewRef.current;
    return (
      current.open &&
      parentCurrent() &&
      !current.previewFetching &&
      current.resourceRef === scope.resourceRef &&
      current.previewUpdatedAt === scope.previewUpdatedAt
    );
  };
  const isCurrentApplyScope = (scope: MutationScope) => {
    if (!isCurrentScope(scope)) return false;
    const latestPreview = queryClient.getQueryData<RenamePreviewResult>([
      "rename-preview",
      scope.resourceRef,
    ]);
    const latestRow = latestPreview?.rows.find((row) => row.fileAssetId === scope.fileAssetId);
    return Boolean(
      latestPreview?.resourceRef === scope.resourceRef &&
      latestPreview.previewOnly === true &&
      latestRow &&
      canReviewRenameRow(latestPreview.truncated, latestRow)
    );
  };
  const isCurrentOperationScope = (scope: OperationVariables) =>
    viewRef.current.open && parentCurrent() && viewRef.current.resourceRef === scope.resourceRef;
  // Result feedback survives this mutation's cache refresh; write admission remains stricter.
  const isCurrentResultScope = (scope: MutationScope, legacyCurrent: boolean) =>
    music
      ? viewRef.current.open && viewRef.current.resourceRef === scope.resourceRef
      : legacyCurrent;

  const verifyMutationAccess = async (actorId = session.data?.user.id) => {
    const [freshSession, freshObserve, freshMode] = await Promise.all([
      session.refetch(),
      observe.refetch(),
      mode.refetch(),
    ]);
    if (
      !freshSession.isSuccess ||
      !freshObserve.isSuccess ||
      !freshMode.isSuccess ||
      (music && (!actorId || freshSession.data?.user.id !== actorId)) ||
      !canRunRenameMutation(
        freshSession.data?.user.role,
        freshObserve.data?.observe,
        freshMode.data?.semantics
      )
    ) {
      throw new Error(
        t("previewRename.renameActionsRequireVerifiedAdministrato")
      );
    }
  };

  // Parent readiness gates admission, not a verified ACK from our already submitted command.
  const isCurrentApplyIntent = (variables: MutationScope, requireParent = true) =>
    !music ||
    (onlineManager.isOnline() &&
      viewRef.current.open &&
      (!requireParent || parentCurrent()) &&
      viewRef.current.resourceRef === variables.resourceRef &&
      !!variables.actorId &&
      viewRef.current.actorId === variables.actorId &&
      applyEpoch.current === variables.epoch &&
      connectivity.current === variables.connectivity);

  const apply = useMutation({
    networkMode: music ? "always" : "online",
    retry: false,
    mutationFn: async (variables: ApplyVariables) => {
      if (!isCurrentApplyIntent(variables)) throw new Error(t("previewRename.renameConfirmationExpired"));
      const reviewedActorId = music ? variables.actorId : session.data?.user.id;
      await verifyMutationAccess(reviewedActorId);
      if (!isCurrentApplyIntent(variables) || !isCurrentApplyScope(variables))
        throw new Error(t("previewRename.thePreviewChangedReviewThe"));
      if (music) {
        const fresh = await api<RenameReviewResult>(
          renameReviewPath(variables.resourceRef, variables.fileAssetId)
        );
        if (
          !variables.reviewed ||
          !isRenameReviewCurrent(
            fresh,
            variables.resourceRef,
            variables.fileAssetId,
            variables.reviewed.row
          ) ||
          JSON.stringify(fresh) !== JSON.stringify(variables.reviewed) ||
          !isCurrentApplyIntent(variables) ||
          !isCurrentApplyScope(variables)
        )
          throw new Error(t("previewRename.theReviewedMusicFileChanged"));
        await verifyMutationAccess(reviewedActorId);
        if (!isCurrentApplyIntent(variables) || !isCurrentApplyScope(variables))
          throw new Error(t("previewRename.thePreviewChangedReviewThe"));
      }
      if (music) applySubmitted.current = true;
      const acknowledgment = await api<{ planId: string; jobId: string }>("/library/rename-apply", {
        method: "POST",
        body: JSON.stringify(buildRenameApplyPayload(variables)),
      });
      return music
        ? parseMusicRenameQueued(acknowledgment, `rename-${variables.token}`)
        : acknowledgment;
    },
    onMutate: (variables) => {
      if (music) {
        if (
          !isCurrentApplyIntent(variables) ||
          (pendingApply.current && pendingApply.current !== variables)
        )
          throw new Error(t("previewRename.renameConfirmationExpired"));
        pendingApply.current = variables;
        setConfirmedReviewKey(null);
        confirmedIntent.current = null;
      }
      if (isCurrentScope(variables)) setFeedback(null);
    },
    onSuccess: ({ jobId, planId }, variables) => {
      if (
        isCurrentApplyIntent(variables, false) &&
        isCurrentResultScope(variables, isCurrentScope(variables))
      ) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "success",
          message: t("previewRename.renamePlanQueuedForExecution", { planId }),
        });
        setJob({ resourceRef: variables.resourceRef, jobId, label: t("previewRename.renameJob") });
        setConfirmedReviewKey(null);
      }
    },
    onError: (error, variables) => {
      if (music && isCurrentApplyIntent(variables, false)) setConfirmedReviewKey(null);
      if (
        isCurrentApplyIntent(variables, false) &&
        isCurrentResultScope(variables, isCurrentScope(variables))
      ) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "error",
          message: t("previewRename.couldNotApplyRename", { message: error.message }),
        });
      }
    },
    onSettled: (_data, _error, variables) => {
      if (pendingApply.current === variables) {
        pendingApply.current = null;
        applySubmitted.current = false;
      }
      if (!isCurrentApplyIntent(variables, false)) return;
      refreshMusic(variables.resourceRef);
      void queryClient.invalidateQueries({
        queryKey: ["rename-operations", variables.resourceRef],
      });
    },
  });

  const recover = useMutation({
    networkMode: music ? "always" : "online",
    retry: false,
    mutationFn: async (variables: OperationVariables) => {
      if (!isCurrentApplyIntent(variables)) throw new Error(t("previewRename.recoveryIntentExpired"));
      await verifyMutationAccess(music ? variables.actorId : session.data?.user.id);
      if (!isCurrentApplyIntent(variables) || !isCurrentOperationScope(variables))
        throw new Error(t("previewRename.theCurrentResourceChangedRetry"));
      if (music) applySubmitted.current = true;
      const acknowledgment = await api<{ planId: string; jobId: string }>(
        "/library/rename-recover",
        {
          method: "POST",
          body: JSON.stringify({ planId: variables.planId }),
        }
      );
      return music ? parseMusicRenameQueued(acknowledgment, variables.planId) : acknowledgment;
    },
    onMutate: (variables) => {
      if (music) {
        if (
          !isCurrentApplyIntent(variables) ||
          (pendingApply.current && pendingApply.current !== variables)
        )
          throw new Error(t("previewRename.recoveryIntentExpired"));
        pendingApply.current = variables;
        confirmedIntent.current = null;
        setConfirmedReviewKey(null);
      }
      if (isCurrentOperationScope(variables)) setFeedback(null);
    },
    onSuccess: ({ jobId, planId }, variables) => {
      if (
        isCurrentApplyIntent(variables, false) &&
        isCurrentResultScope(variables, isCurrentOperationScope(variables))
      ) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "success",
          message: t("previewRename.metadataRecoveryForPlanQueued", { planId }),
        });
        setJob({ resourceRef: variables.resourceRef, jobId, label: t("previewRename.metadataRecoveryJob") });
      }
    },
    onError: (error, variables) => {
      if (
        isCurrentApplyIntent(variables, false) &&
        isCurrentResultScope(variables, isCurrentOperationScope(variables))
      ) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "error",
          message: t("previewRename.couldNotRecoverRenameMetadata", { message: error.message }),
        });
      }
    },
    onSettled: (_data, _error, variables) => {
      if (pendingApply.current === variables) {
        pendingApply.current = null;
        applySubmitted.current = false;
      }
      if (!isCurrentApplyIntent(variables, false)) return;
      refreshMusic(variables.resourceRef);
      void queryClient.invalidateQueries({
        queryKey: ["rename-operations", variables.resourceRef],
      });
    },
  });

  const resume = useMutation({
    retry: false,
    mutationFn: async (variables: OperationVariables) => {
      if (variables.resourceRef.startsWith("album:"))
        throw new Error(t("previewRename.physicalMusicRenameResumeIs"));
      await verifyMutationAccess();
      if (!isCurrentOperationScope(variables))
        throw new Error(t("previewRename.theCurrentResourceChangedRetry"));
      return api<{ planId: string; jobId: string }>("/library/rename-resume", {
        method: "POST",
        body: JSON.stringify({ planId: variables.planId }),
      });
    },
    onMutate: (variables) => {
      if (isCurrentOperationScope(variables)) setFeedback(null);
    },
    onSuccess: ({ jobId, planId }, variables) => {
      if (isCurrentOperationScope(variables)) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "success",
          message: t("previewRename.resumeForOriginalPlanQueued", { planId }),
        });
        setJob({ resourceRef: variables.resourceRef, jobId, label: t("previewRename.renameResumeJob") });
        setConfirmedResumePlanKey(null);
      }
    },
    onError: (error, variables) => {
      if (isCurrentOperationScope(variables)) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "error",
          message: t("previewRename.couldNotResumeOriginalRename", { message: error.message }),
        });
      }
    },
    onSettled: (_data, _error, variables) => {
      void queryClient.invalidateQueries({
        queryKey: ["rename-operations", variables.resourceRef],
      });
    },
  });

  const cancel = useMutation({
    networkMode: music ? "always" : "online",
    retry: false,
    mutationFn: async (variables: OperationVariables) => {
      if (!isCurrentApplyIntent(variables)) throw new Error(t("previewRename.cancellationIntentExpired"));
      await verifyMutationAccess(music ? variables.actorId : session.data?.user.id);
      if (!isCurrentApplyIntent(variables) || !isCurrentOperationScope(variables))
        throw new Error(t("previewRename.theCurrentResourceChangedRetry"));
      if (music) applySubmitted.current = true;
      const acknowledgment = await api<{ planId: string; status: "cancelled" }>(
        "/library/rename-cancel",
        {
          method: "POST",
          body: JSON.stringify({ planId: variables.planId }),
        }
      );
      if (
        music &&
        (acknowledgment?.planId !== variables.planId || acknowledgment?.status !== "cancelled")
      )
        throw new Error(t("previewRename.unverifiedCancellationReloadOperationsBe"));
      return acknowledgment;
    },
    onMutate: (variables) => {
      if (music) {
        if (
          !isCurrentApplyIntent(variables) ||
          (pendingApply.current && pendingApply.current !== variables)
        )
          throw new Error(t("previewRename.cancellationIntentExpired"));
        pendingApply.current = variables;
        confirmedIntent.current = null;
        setConfirmedReviewKey(null);
      }
      if (isCurrentOperationScope(variables)) setFeedback(null);
    },
    onSuccess: ({ planId }, variables) => {
      if (
        isCurrentApplyIntent(variables, false) &&
        isCurrentResultScope(variables, isCurrentOperationScope(variables))
      ) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "success",
          message: t("previewRename.planWasCancelledAfterThe", { planId }),
        });
      }
    },
    onError: (error, variables) => {
      if (
        isCurrentApplyIntent(variables, false) &&
        isCurrentResultScope(variables, isCurrentOperationScope(variables))
      ) {
        setFeedback({
          resourceRef: variables.resourceRef,
          previewUpdatedAt: variables.previewUpdatedAt,
          kind: "error",
          message: t("previewRename.couldNotCancelRenamePlan", { message: error.message }),
        });
      }
    },
    onSettled: (_data, _error, variables) => {
      if (pendingApply.current === variables) {
        pendingApply.current = null;
        applySubmitted.current = false;
      }
      if (!isCurrentApplyIntent(variables, false)) return;
      refreshMusic(variables.resourceRef);
      void queryClient.invalidateQueries({
        queryKey: ["rename-operations", variables.resourceRef],
      });
    },
  });

  function refreshMusic(ref: string) {
    if (!ref.startsWith("album:")) return;
    for (const target of libraryMetadataRefreshTargets("album", ref.slice(6)))
      void queryClient.invalidateQueries(target);
  }

  useEffect(() => {
    setSelection(null);
    setConfirmedReviewKey(null);
    setConfirmedResumePlanKey(null);
    if (!music) setFeedback(null);
  }, [resourceRef, preview.dataUpdatedAt, music]);

  useEffect(() => {
    setJob(null);
    setFeedback(null);
  }, [resourceRef]);

  useEffect(() => {
    if (music) setConfirmedReviewKey(null);
  }, [
    music,
    session.data?.user.id,
    session.data?.user.role,
    observe.data?.observe,
    mode.data?.semantics?.mode,
  ]);

  const completedPlanIds =
    operations.data?.operations
      .filter((operation) => operation.status === "completed")
      .map((operation) => operation.planId)
      .sort()
      .join(",") ?? "";
  useEffect(() => {
    if (open && completedPlanIds) {
      void queryClient.invalidateQueries({ queryKey: ["rename-preview", resourceRef] });
      if (resourceRef.startsWith("album:")) {
        void queryClient.invalidateQueries({ queryKey: ["music-organize-preview", resourceRef] });
        for (const target of libraryMetadataRefreshTargets("album", resourceRef.slice(6)))
          void queryClient.invalidateQueries(target);
      }
    }
  }, [completedPlanIds, open, queryClient, resourceRef]);

  const close = () => {
    if (
      music &&
      (((apply.isPending || recover.isPending || cancel.isPending) && applySubmitted.current) ||
        resume.isPending ||
        batchBusy)
    )
      return;
    viewRef.current.open = false;
    applyEpoch.current++;
    confirmedIntent.current = null;
    setOpen(false);
    setSelection(null);
    setConfirmedReviewKey(null);
    setConfirmedResumePlanKey(null);
    setFeedback(null);
    setJob(null);
    setBatchResource(null);
    setOrganizeResource(null);
    onClose?.();
  };

  const ready = rows.filter((row) => row.status === "ready").length;
  const unchanged = rows.filter((row) => row.status === "unchanged").length;
  const needsReview = rows.filter((row) => row.status === "needs_review").length;
  const selectedReview =
    selectedRow &&
    currentPreview &&
    preview.isSuccess &&
    !preview.isFetching &&
    canReviewRenameRow(currentPreview.truncated, selectedRow) &&
    review.isSuccess &&
    !review.isFetching &&
    !preview.isFetching &&
    review.data &&
    isRenameReviewCurrent(review.data, resourceRef, selectedRow.fileAssetId, selectedRow)
      ? review.data
      : null;
  const reviewConfirmationKey = selectedReview
    ? JSON.stringify([
        selectedReview.resourceRef,
        selectedReview.fileAssetId,
        selectedReview.token,
        selectedReview.files.map((file) => [
          file.sourcePath,
          file.targetPath,
          file.sha256,
          file.sizeBytes,
        ]),
      ])
    : null;
  const confirmationCurrent = () =>
    !music ||
    (!!confirmedIntent.current &&
      onlineManager.isOnline() &&
      confirmedIntent.current.actorId === viewRef.current.actorId &&
      confirmedIntent.current.epoch === applyEpoch.current &&
      confirmedIntent.current.connectivity === connectivity.current &&
      confirmedIntent.current.key === reviewConfirmationKey);
  const confirmed =
    reviewConfirmationKey !== null &&
    confirmedReviewKey === reviewConfirmationKey &&
    confirmationCurrent();
  const singleActionsBusy =
    apply.isPending || recover.isPending || resume.isPending || cancel.isPending;
  const actionsBusy = singleActionsBusy || batchBusy;
  const currentFeedback =
    open &&
    feedback?.resourceRef === resourceRef &&
    (music || feedback.previewUpdatedAt === preview.dataUpdatedAt)
      ? feedback
      : null;
  const currentJob = open && job?.resourceRef === resourceRef ? job : null;
  const mutationGateMessage =
    t("previewRename.renameMutationsRequireVerifiedAdministra");

  return (
    <>
      {!initiallyOpen && (
        <Button variant="secondary" onClick={() => setOpen(true)}>{t("previewRename.previewRename")}</Button>
      )}
      <WorkspaceDialog
        open={open}
        onClose={close}
        title={t("previewRename.previewRename2", { title })}
        description={
          music
            ? undefined
            : t("previewRename.previewAndReviewAreRead")
        }
        width="4xl"
      >
        {music && organizeResource === resourceRef ? (
          <MusicOrganize
            key={resourceRef}
            resourceRef={resourceRef}
            actorId={session.data?.user.id ?? ""}
            actorRole={session.data?.user.role}
            actorError={session.isError}
            canMutate={canMutate && !singleActionsBusy}
            isCurrent={() => open && parentCurrent() && !singleActionsBusy}
            verifyAccess={() => verifyMutationAccess(session.data?.user.id)}
            onBusy={setBatchBusy}
            onQueued={() => {
              void queryClient.invalidateQueries({
                queryKey: ["music-organize-preview", resourceRef],
              });
              void queryClient.invalidateQueries({ queryKey: ["rename-preview", resourceRef] });
              void queryClient.invalidateQueries({ queryKey: ["rename-operations", resourceRef] });
            }}
            onBack={() => setOrganizeResource(null)}
          />
        ) : preview.isPending ? (
          <p role="status" className="py-6 text-sm text-ink-3">{t("previewRename.calculatingNamesFromCurrentLibrary")}</p>
        ) : preview.isError ? (
          <QueryErrorState error={preview.error} onRetry={() => void preview.refetch()} />
        ) : currentPreview && batchOpen ? (
          <MusicRenameBatch
            resourceRef={resourceRef}
            rows={currentPreview.truncated ? [] : rows}
            scopeKey={`${resourceRef}:${preview.dataUpdatedAt}:${session.data?.user.id ?? ""}`}
            canMutate={canMutate && !singleActionsBusy}
            isCurrent={() =>
              open &&
              parentCurrent() &&
              preview.isSuccess &&
              !preview.isFetching &&
              !currentPreview.truncated &&
              !singleActionsBusy
            }
            verifyAccess={() => verifyMutationAccess(session.data?.user.id)}
            onBusy={setBatchBusy}
            onQueued={() => {
              void queryClient.invalidateQueries({ queryKey: ["rename-preview", resourceRef] });
              void queryClient.invalidateQueries({ queryKey: ["rename-operations", resourceRef] });
            }}
            onBack={() => setBatchResource(null)}
          />
        ) : currentPreview ? (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2 text-meta">
              <StateChip tone="info">{t("previewRename.willRename2", { ready })}</StateChip>
              <StateChip tone="success">{t("previewRename.alreadyCorrect2", { unchanged })}</StateChip>
              <ReviewStateChip>{t("previewRename.needReview", { needsReview })}</ReviewStateChip>
              <span className="self-center text-ink-3">
                {(Boolean(preview.data.totalFiles === 1) ? t("previewRename.mappedFile", { totalFiles: preview.data.totalFiles }) : t("previewRename.mappedFiles", { totalFiles: preview.data.totalFiles }))}
              </span>
            </div>

            {music && currentPreview.totalFiles > 0 && (
              <Button
                variant="secondary"
                disabled={actionsBusy || preview.isFetching}
                onClick={() => {
                  setSelection(null);
                  setConfirmedReviewKey(null);
                  setBatchResource(null);
                  setOrganizeResource(resourceRef);
                }}
              >
                <UiIcon name="drive_file_move" />{t("previewRename.organizeFiles")}</Button>
            )}
            {music && !currentPreview.truncated && ready > 0 && (
              <Button
                variant="secondary"
                disabled={actionsBusy || preview.isFetching}
                onClick={() => {
                  setSelection(null);
                  setConfirmedReviewKey(null);
                  setBatchResource(resourceRef);
                }}
              >
                <UiIcon name="checklist" />{t("previewRename.selectFiles")}</Button>
            )}

            {currentPreview.truncated ? (
              <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-ink">{t("previewRename.thisItemHasMoreThan")}</p>
            ) : null}

            {rows.length === 0 ? (
              <p className="border-y border-rule py-5 text-sm text-ink-3">{t("previewRename.noPresentMappedMediaFiles")}</p>
            ) : (
              <div
                role="region"
                aria-label={t("previewRename.renamePreviewFileTable")}
                tabIndex={0}
                className="overflow-x-auto border-y border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <table className="w-full min-w-[760px] border-collapse text-left">
                  <thead className="border-b border-rule bg-shell">
                    <tr className="text-label uppercase tracking-label text-ink-3">
                      <th className="px-3 py-2">{t("previewRename.state")}</th>
                      <th className="px-3 py-2">{t("previewRename.current")}</th>
                      <th className="px-3 py-2">{t("previewRename.proposed")}</th>
                      <th className="px-3 py-2">{t("previewRename.evidence")}</th>
                      <th className="px-3 py-2">{t("previewRename.action")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rule">
                    {rows.map((row) => (
                      <Fragment key={row.fileAssetId}>
                        <tr className="align-top">
                          <td className="px-3 py-3">{state(row)}</td>
                          <td className="max-w-[22rem] px-3 py-3">
                            <p className="break-all font-mono text-meta text-ink-2">
                              <PathDiffText before={row.currentPath} after={row.proposedPath} side="before" />
                            </p>
                          </td>
                          <td className="max-w-[22rem] px-3 py-3">
                            {row.proposedPath ? (
                              <p className="break-all font-mono text-meta text-ink">
                                <PathDiffText before={row.currentPath} after={row.proposedPath} side="after" />
                              </p>
                            ) : (
                              <span className="text-meta text-ink-2">{t("previewRename.withheldPendingReview")}</span>
                            )}
                            {row.warnings.length > 0 ? (
                              <ul className="mt-2 space-y-1 border-l-2 border-warning pl-2 text-meta text-ink-2">
                                {row.warnings.map((warning) => (
                                  <li key={warning}>• {warning}</li>
                                ))}
                              </ul>
                            ) : null}
                          </td>
                          <td className="px-3 py-3 text-meta text-ink-3">
                            <p>{t("previewRename.quality", { quality: row.quality ?? t("podcastDetailPage.notRecorded") })}</p>
                            <p>{t("previewRename.representation", { representation: row.representation ?? t("residual.default_legacy_3b0a0f") })}</p>
                            <p>{t("previewRename.releaseGroup", { releaseGroup: row.releaseGroup ?? t("podcastDetailPage.notRecorded") })}</p>
                            {row.companionsTruncated ? (
                              <p className="mt-2 border-l-2 border-warning pl-2 text-ink-2">{t("previewRename.companionPreviewIsIncomplete")}</p>
                            ) : null}
                          </td>
                          <td className="px-3 py-3">
                            {row.status === "ready" ? (
                              <div className="space-y-1">
                                <Button
                                  variant="secondary"
                                  disabled={
                                    !preview.isSuccess ||
                                    preview.isFetching ||
                                    !canReviewRenameRow(currentPreview.truncated, row)
                                  }
                                  aria-expanded={selectedFileAssetId === row.fileAssetId}
                                  aria-controls={`rename-review-${row.fileAssetId}`}
                                  onClick={() => {
                                    const scope = {
                                      resourceRef,
                                      previewUpdatedAt: preview.dataUpdatedAt,
                                      fileAssetId: row.fileAssetId,
                                    };
                                    setSelection(scope);
                                    setConfirmedReviewKey(null);
                                    setFeedback(null);
                                    void queryClient.invalidateQueries({
                                      queryKey: [
                                        "rename-review",
                                        resourceRef,
                                        row.fileAssetId,
                                        preview.dataUpdatedAt,
                                      ],
                                      exact: true,
                                    });
                                  }}
                                >
                                  {selectedFileAssetId === row.fileAssetId
                                    ? t("previewRename.reviewAgain")
                                    : t("previewRename.review")}
                                </Button>
                                {!canReviewRenameRow(currentPreview.truncated, row) ? (
                                  <p className="max-w-32 break-words text-meta text-ink-3">
                                    {currentPreview.truncated
                                      ? t("previewRename.fullPreviewRequired")
                                      : t("previewRename.companionListIncomplete")}
                                  </p>
                                ) : null}
                              </div>
                            ) : (
                              <span className="text-meta text-ink-3">{t("previewRename.notReady")}</span>
                            )}
                          </td>
                        </tr>
                        {(row.companions ?? []).map((companion) => (
                          <tr key={companion.currentPath} className="align-top bg-shell/40">
                            <td className="px-3 py-2">
                              <p className="mb-1 text-meta capitalize text-ink-3">
                                {companion.kind}
                              </p>
                              {state(companion)}
                            </td>
                            <td className="max-w-[22rem] px-3 py-2">
                              <p className="break-all border-l-2 border-rule pl-2 font-mono text-meta text-ink-2">
                                {companion.currentPath}
                              </p>
                            </td>
                            <td className="max-w-[22rem] px-3 py-2">
                              {companion.proposedPath ? (
                                <p className="break-all font-mono text-meta text-ink">
                                  {companion.proposedPath}
                                </p>
                              ) : (
                                <span className="text-meta text-ink-2">{t("previewRename.withheldPendingReview")}</span>
                              )}
                              {companion.warnings.length ? (
                                <ul className="mt-2 space-y-1 border-l-2 border-warning pl-2 text-meta text-ink-2">
                                  {companion.warnings.map((warning) => (
                                    <li key={warning}>{warning}</li>
                                  ))}
                                </ul>
                              ) : null}
                            </td>
                            <td className="max-w-[14rem] break-all px-3 py-2 text-meta text-ink-3">
                              {companion.kind === "subtitle" ? (
                                <p>{t("previewRename.language", { language: companion.language ?? t("podcastDetailPage.notRecorded") })}</p>
                              ) : null}
                              {companion.forced ? <p>{t("previewRename.forced")}</p> : null}
                              {companion.hearingImpaired ? <p>{t("previewRename.hearingImpaired")}</p> : null}
                              {companion.artifactIds.map((id) => (
                                <p key={id}>{id}</p>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {selectedFileAssetId ? (
              <section
                id={`rename-review-${selectedFileAssetId}`}
                aria-label={t("previewRename.reviewExactRenameSet")}
                className="border-y border-rule py-4"
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold">{t("previewRename.reviewExactRenameSet")}</h3>
                      <p className="mt-1 text-meta text-ink-3">{t("previewRename.theServerReviewIsRead")}</p>
                    </div>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setSelection(null);
                        setConfirmedReviewKey(null);
                        setFeedback(null);
                      }}
                    >{t("previewRename.closeReview")}</Button>
                  </div>

                  {review.isFetching ? (
                    <p role="status" className="text-sm text-ink-3">
                      {review.data ? t("previewRename.refreshingTheImmutableReview") : t("previewRename.loadingReviewedPaths")}
                    </p>
                  ) : review.isError ? (
                    <QueryErrorState error={review.error} onRetry={() => void review.refetch()} />
                  ) : selectedReview ? (
                    <>
                      <p className="text-meta text-ink-2">
                        {(Boolean(selectedReview.files.length === 1) ? (Boolean(selectedReview.files.length === 2) ? t("previewRename.reviewedFile1PrimaryMedia", { length: selectedReview.files.length, length2: selectedReview.files.length - 1 }) : t("previewRename.reviewedFile1PrimaryMedia2", { length: selectedReview.files.length, length2: selectedReview.files.length - 1 })) : (Boolean(selectedReview.files.length === 2) ? t("previewRename.reviewedFiles1PrimaryMedia", { length: selectedReview.files.length, length2: selectedReview.files.length - 1 }) : t("previewRename.reviewedFiles1PrimaryMedia2", { length: selectedReview.files.length, length2: selectedReview.files.length - 1 })))}</p>
                      <div
                        role="region"
                        aria-label={t("previewRename.reviewedRenamePaths")}
                        tabIndex={0}
                        className="overflow-x-auto border-y border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <table className="w-full min-w-[700px] border-collapse text-left text-meta">
                          <thead className="border-b border-rule bg-canvas uppercase text-ink-3">
                            <tr>
                              <th className="px-2 py-2">{t("previewRename.before")}</th>
                              <th className="px-2 py-2">{t("previewRename.after")}</th>
                              <th className="px-2 py-2">{t("previewRename.sha256Bytes")}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-rule">
                            {selectedReview.files.map((file, index) => (
                              <tr key={`${file.sourcePath}-${index}`} className="align-top">
                                <td className="max-w-[22rem] break-all px-2 py-2 font-mono text-ink-2">
                                  {file.sourcePath}
                                </td>
                                <td className="max-w-[22rem] break-all px-2 py-2 font-mono text-ink">
                                  {file.targetPath}
                                </td>
                                <td className="max-w-[18rem] break-all px-2 py-2 font-mono text-ink-3">
                                  <p>{file.sha256}</p>
                                  <p title={t("previewRename.bytes", { sizeBytes: formatNumber(file.sizeBytes) })}>{formatBytes(file.sizeBytes)}</p>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <label className="flex items-start gap-2 border-l-2 border-info pl-3 py-1 text-meta text-ink">
                        <input
                          type="checkbox"
                          className="mt-0.5 accent-accent"
                          checked={confirmed}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            const actorId = viewRef.current.actorId;
                            if (music) {
                              confirmedIntent.current =
                                checked &&
                                onlineManager.isOnline() &&
                                actorId &&
                                reviewConfirmationKey
                                  ? {
                                      key: reviewConfirmationKey,
                                      actorId,
                                      epoch: applyEpoch.current,
                                      connectivity: connectivity.current,
                                    }
                                  : null;
                            }
                            setConfirmedReviewKey(
                              checked && (!music || confirmedIntent.current)
                                ? reviewConfirmationKey
                                : null
                            );
                          }}
                        />
                        <span>{(Boolean(selectedReview.files.length === 2) ? t("previewRename.iConfirmTheseExactBefore", { length: selectedReview.files.length, length2: selectedReview.files.length - 1 }) : t("previewRename.iConfirmTheseExactBefore2", { length: selectedReview.files.length, length2: selectedReview.files.length - 1 }))}</span>
                      </label>
                      {!canMutate ? (
                        <p className="text-meta text-ink-3">{mutationGateMessage}</p>
                      ) : null}
                      {currentFeedback ? (
                        <p
                          role={currentFeedback.kind === "error" ? "alert" : "status"}
                          className={
                            currentFeedback.kind === "error"
                              ? "min-w-0 break-all text-sm text-danger"
                              : "min-w-0 break-all text-sm text-success"
                          }
                        >
                          {currentFeedback.message}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="primary"
                          disabled={
                            !canMutate ||
                            !confirmed ||
                            actionsBusy ||
                            !selectedReview ||
                            (music && !online)
                          }
                          onClick={() => {
                            if (
                              !selectedReview ||
                              !confirmed ||
                              !confirmationCurrent() ||
                              pendingApply.current ||
                              !canMutate ||
                              !currentPreview ||
                              !selectedRow ||
                              !canReviewRenameRow(currentPreview.truncated, selectedRow)
                            )
                              return;
                            const actorId = viewRef.current.actorId;
                            if (music && !actorId) return;
                            const variables: ApplyVariables = Object.freeze({
                              resourceRef,
                              previewUpdatedAt: preview.dataUpdatedAt,
                              fileAssetId: selectedReview.fileAssetId,
                              token: selectedReview.token,
                              ...(music
                                ? {
                                    reviewed: structuredClone(selectedReview),
                                    actorId: actorId!,
                                    epoch: applyEpoch.current,
                                    connectivity: connectivity.current,
                                  }
                                : {}),
                            });
                            if (music) pendingApply.current = variables;
                            apply.mutate(variables);
                          }}
                        >
                          {apply.isPending ? t("previewRename.submittingRename") : t("previewRename.applyRename")}
                        </Button>
                        {!canMutate ? (
                          <span className="text-meta text-ink-3">{t("previewRename.reviewRemainsAvailableMutationIs")}</span>
                        ) : null}
                      </div>
                    </>
                  ) : review.isSuccess ? (
                    <p role="alert" className="text-sm text-danger">{t("previewRename.theServerReviewNoLonger")}</p>
                  ) : null}
                </div>
              </section>
            ) : null}

            <p className="text-meta leading-relaxed text-ink-3">{t("previewRename.filesWithIncompleteEvidenceStay")}</p>
          </div>
        ) : preview.isSuccess ? (
          <p role="status" className="py-6 text-sm text-ink-3">{t("previewRename.thePreviewResponseDidNot")}</p>
        ) : null}

        {observe.isError ? (
          <p role="alert" className="text-meta text-danger">{t("previewRename.couldNotVerifyObserveDeny", { message: observe.error.message })}
          </p>
        ) : null}
        {mode.isError ? (
          <p role="alert" className="text-meta text-danger">{t("previewRename.couldNotVerifyRuntimeMode", { message: mode.error.message })}
          </p>
        ) : null}

        <section className="space-y-3 border-t border-rule pt-4" aria-label={t("previewRename.renameOperations")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">{t("previewRename.renameOperations")}</h3>
            {!canMutate && operations.data?.operations.length ? (
              <span className="text-meta text-ink-3">{mutationGateMessage}</span>
            ) : null}
          </div>
          {operations.isPending ? (
            <p role="status" className="text-meta text-ink-3">{t("previewRename.loadingRenameOperations")}</p>
          ) : operations.isError ? (
            <QueryErrorState error={operations.error} onRetry={() => void operations.refetch()} />
          ) : operations.data?.operations.length ? (
            <ul className="divide-y divide-rule border-y border-rule">
              {operations.data.operations.map((operation) => {
                const error = operationError(operation.error);
                const originalPlanFiles = Array.isArray(operation.files)
                  ? operation.files.slice(0, 101)
                  : [];
                const originalPlanReviewable = isOriginalRenamePlanReviewable(operation.files);
                const resumePlanKey = JSON.stringify([
                  resourceRef,
                  preview.dataUpdatedAt,
                  operation.planId,
                  operation.updatedAt,
                  originalPlanFiles.map((file) => [
                    file.sourcePath,
                    file.targetPath,
                    file.sha256,
                    file.sizeBytes,
                  ]),
                ]);
                const originalPlanConfirmed = confirmedResumePlanKey === resumePlanKey;
                const scope: OperationVariables = {
                  resourceRef,
                  previewUpdatedAt: preview.dataUpdatedAt,
                  fileAssetId: operation.fileAssetId,
                  planId: operation.planId,
                };
                return (
                  <li key={operation.planId} className="space-y-2 py-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <span className="min-w-0 max-w-full break-all text-meta text-ink">
                        {operation.planId}
                      </span>
                      <span className="text-label uppercase text-ink-2">
                        {operation.status.replaceAll("_", " ")}
                      </span>
                      <span className="text-meta text-ink-3">{t("previewRename.updated", { operationTimestamp: operationTimestamp(operation.updatedAt) })}
                      </span>
                    </div>
                    {error ? (
                      <p
                        role="alert"
                        className="min-w-0 max-w-full break-all text-meta text-danger"
                      >
                        {error}
                      </p>
                    ) : null}
                    {operation.status === "metadata_pending" ? (
                      <p className="text-meta text-ink-3">{t("previewRename.recoverMetadataIsDatabaseOnly")}</p>
                    ) : null}
                    {operation.status === "needs_review" ? (
                      <div className="space-y-3 border-l-2 border-warning pl-3">
                        <p className="text-meta text-ink-2">
                          {music
                            ? t("previewRename.musicRenameRequiresReviewCancellation")
                            : t("previewRename.someFilesMayAlreadyHave")}
                        </p>
                        {originalPlanFiles.length ? (
                          <div
                            role="region"
                            aria-label={t("previewRename.originalRenamePaths")}
                            tabIndex={0}
                            className="overflow-x-auto border-y border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <table className="w-full min-w-[680px] border-collapse text-left text-meta">
                              <thead className="border-b border-rule bg-shell uppercase text-ink-3">
                                <tr>
                                  <th className="px-2 py-2">{t("previewRename.originalBefore")}</th>
                                  <th className="px-2 py-2">{t("previewRename.originalApprovedTarget")}</th>
                                  <th className="px-2 py-2">{t("previewRename.sha256Bytes")}</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-rule">
                                {originalPlanFiles.map((file, index) => (
                                  <tr key={`${file.sourcePath}-${index}`} className="align-top">
                                    <td className="max-w-[22rem] break-all px-2 py-2 font-mono text-ink-2">
                                      {file.sourcePath}
                                    </td>
                                    <td className="max-w-[22rem] break-all px-2 py-2 font-mono text-ink">
                                      {file.targetPath}
                                    </td>
                                    <td className="max-w-[18rem] break-all px-2 py-2 font-mono text-ink-3">
                                      <p>{file.sha256}</p>
                                      <p title={t("previewRename.bytes", { sizeBytes: formatNumber(file.sizeBytes) })}>{formatBytes(file.sizeBytes)}</p>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : null}
                        {music ? null : !originalPlanReviewable ? (
                          <p role="status" className="text-meta text-danger">
                            {originalPlanFiles.length === 0
                              ? t("previewRename.theOriginalFilePlanIs")
                              : t("previewRename.theOriginalPlanExceedsThe")}
                          </p>
                        ) : (
                          <>
                            <p className="text-meta text-ink-2">{t("previewRename.resumingUsesOnlyTheOriginal")}</p>
                            <label className="flex items-start gap-2 text-meta text-ink">
                              <input
                                type="checkbox"
                                className="mt-0.5 accent-accent"
                                checked={originalPlanConfirmed}
                                onChange={(event) =>
                                  setConfirmedResumePlanKey(
                                    event.currentTarget.checked ? resumePlanKey : null
                                  )
                                }
                              />
                              <span>{t("previewRename.iReviewedThesePathsAnd")}</span>
                            </label>
                            {!canMutate ? (
                              <p className="text-meta text-ink-3">{mutationGateMessage}</p>
                            ) : null}
                            {canOfferRenameResume(
                              operation.status,
                              operation.files,
                              resourceRef
                            ) ? (
                              <Button
                                variant="primary"
                                disabled={!canMutate || !originalPlanConfirmed || actionsBusy}
                                onClick={() => {
                                  if (
                                    !canMutate ||
                                    !originalPlanConfirmed ||
                                    !canOfferRenameResume(
                                      operation.status,
                                      operation.files,
                                      resourceRef
                                    )
                                  )
                                    return;
                                  resume.mutate(scope);
                                }}
                              >
                                {resume.isPending && resume.variables?.planId === operation.planId
                                  ? t("previewRename.queueingResume")
                                  : t("previewRename.resumeOriginalPlan")}
                              </Button>
                            ) : null}
                          </>
                        )}
                      </div>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      {canRecoverRenameOperation(operation.status) ? (
                        <Button
                          variant="secondary"
                          disabled={!canMutate || actionsBusy || (music && !online)}
                          onClick={() => {
                            if (!music) {
                              recover.mutate(scope);
                              return;
                            }
                            const actorId = session.data?.user.id;
                            if (
                              !actorId ||
                              actorId !== viewRef.current.actorId ||
                              !canMutate ||
                              !onlineManager.isOnline() ||
                              !isCurrentOperationScope(scope) ||
                              pendingApply.current ||
                              actionsBusy
                            )
                              return;
                            const variables: OperationVariables = Object.freeze({
                              ...scope,
                              actorId,
                              epoch: applyEpoch.current,
                              connectivity: connectivity.current,
                            });
                            pendingApply.current = variables;
                            recover.mutate(variables);
                          }}
                        >
                          {recover.isPending && recover.variables?.planId === operation.planId
                            ? t("previewRename.queueingRecovery")
                            : t("previewRename.recoverMetadata")}
                        </Button>
                      ) : null}
                      {canCancelRenameOperation(operation.status) ? (
                        <Button
                          variant="danger"
                          disabled={!canMutate || actionsBusy || (music && !online)}
                          onClick={() => {
                            if (!music) {
                              cancel.mutate(scope);
                              return;
                            }
                            const actorId = session.data?.user.id;
                            if (
                              !actorId ||
                              actorId !== viewRef.current.actorId ||
                              !canMutate ||
                              !onlineManager.isOnline() ||
                              !isCurrentOperationScope(scope) ||
                              pendingApply.current ||
                              actionsBusy
                            )
                              return;
                            const variables: OperationVariables = Object.freeze({
                              ...scope,
                              actorId,
                              epoch: applyEpoch.current,
                              connectivity: connectivity.current,
                            });
                            pendingApply.current = variables;
                            cancel.mutate(variables);
                          }}
                        >
                          {cancel.isPending && cancel.variables?.planId === operation.planId
                            ? t("previewRename.checkingCancellation")
                            : t("previewRename.cancelIfUntouched")}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-meta text-ink-3">{t("previewRename.noRenameOperationsForThis")}</p>
          )}
          {currentFeedback && !selectedReview ? (
            <p
              role={currentFeedback.kind === "error" ? "alert" : "status"}
              className={
                currentFeedback.kind === "error"
                  ? "min-w-0 break-all text-sm text-danger"
                  : "min-w-0 break-all text-sm text-success"
              }
            >
              {currentFeedback.message}
            </p>
          ) : null}
          {currentJob ? (
            <div className="min-w-0 max-w-full break-all">
              <JobFeedback
                jobId={currentJob.jobId}
                label={currentJob.label}
                refreshKey="rename-operations"
                secondRefreshKey="rename-preview"
              />
            </div>
          ) : null}
        </section>
      </WorkspaceDialog>
    </>
  );
}

/** VI072: one side of a rename with only the changed part marked; unchanged rows stay plain. */
function PathDiffText({
  before,
  after,
  side,
}: {
  before: string;
  after: string | null;
  side: "before" | "after";
}) {
  if (!after || after === before) return <>{side === "before" ? before : after}</>;
  const diff = pathDiff(before, after);
  const changed = side === "before" ? diff.removed : diff.added;
  return (
    <>
      {diff.prefix}
      {changed ? (
        side === "before" ? (
          <del className="rounded-control bg-danger/15 text-danger decoration-danger/60">{changed}</del>
        ) : (
          <ins className="rounded-control bg-success/20 font-semibold text-ink no-underline">{changed}</ins>
        )
      ) : null}
      {diff.suffix}
    </>
  );
}
