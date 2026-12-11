import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UiIcon } from "./UiIcon.js";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  canCancelRenameOperation,
  canRecoverRenameOperation,
  canResumeRenameOperation,
  canRunRenameMutation,
  isPendingRenameOperation,
  renameOperationsPath,
} from "../lib/rename-actions.js";
import {
  buildRootMoveApplyPayload,
  rootMovePolicyPath, rootMoveSelection, rootMoveConfirmationContext, isRootMovePreviewCurrent, canApplyRootMovePreview,
  type RootMoveSelection, type RootMoveActionMode,
  isRootMoveReviewCurrent,
  movableRootMoveRows,
  rootMoveOperations,
  rootMovePreviewPath,
  rootMoveReviewPath,
  type RootFolderOption,
  type RootMoveApplyResult,
  type RootMoveOperation,
  type RootMovePreview,
  type RootMoveReview,
} from "../lib/root-move-actions.js";
import { Button, QueryErrorState, StateChip } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { RootMoveTransferNotice, rootMoveTransferAllowed } from "./RootMoveTransferNotice.js";
import type { VideoRootPolicyView } from "@mediarr/contracts/video-root-policy";

interface RuntimeModeResponse {
  semantics?: { mode?: unknown; allowsDestructive?: unknown };
}

const GATE_MESSAGE = () =>
  t("residual.moving_files_requires_verified_administrator_access__ab94bc");

function operationError(error: RootMoveOperation["error"]): string | null {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") return error.message ?? JSON.stringify(error);
  return null;
}

/**
 * G8: "Move to root folder" for a Movie or Series: realign its files with the root folder the
 * representation profile names (after the profile's root changed). The preview is read-only.
 * Apply re-reviews every ready file, then the server admits the whole item in one transaction
 * after checking the transfer capability; supported cross-device moves copy and verify files.
 * Files keep their asset ids and the representation follows its files.
 */
export function MoveRootFolder({
  resourceRef,
  domain,
  title,
}: {
  resourceRef: string;
  domain: "movie" | "series";
  title: string;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const [open, setOpen] = useState(false);
  const [targetId, setTargetId] = useState("");
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; message: string } | null>(
    null
  );
  const [actionMode, setActionMode] = useState<RootMoveActionMode>("align");
  const [slotKey, setSlotKey] = useState("");
  const isAdmin = session.isSuccess && session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: open && isAdmin });
  const mode = useQuery({
    queryKey: ["ops-mode"],
    queryFn: () => api<RuntimeModeResponse>("/operations/mode"),
    enabled: open && isAdmin,
    refetchInterval: open ? 15_000 : false,
  });
  const roots = useQuery({
    queryKey: ["root-folders", domain],
    queryFn: () =>
      api<{ rootFolders: RootFolderOption[] }>(
        `/root-folders?domain=${encodeURIComponent(domain)}`
      ),
    enabled: open,
  });
  const policy = useQuery({
    queryKey: ["root-move-policy", resourceRef],
    queryFn: ({ signal }) => api<VideoRootPolicyView>(rootMovePolicyPath(resourceRef), { signal }),
    enabled: open && isAdmin, staleTime: 0, refetchOnWindowFocus: false,
  });
  const policyView = policy.isSuccess && policy.data.resourceRef === resourceRef ? policy.data : null;
  const selectedSlotKey = slotKey || policyView?.slots?.find((slot) => slot.editable)?.key || "";
  const selection = rootMoveSelection(resourceRef, actionMode, selectedSlotKey, targetId, policyView);
  const prepareEmpty = domain === "movie" && isAdmin && observe.data?.observe === true && actionMode === "set";
  const preview = useQuery({
    queryKey: ["root-move-preview", resourceRef, selection?.context ?? null, prepareEmpty],
    queryFn: ({ signal }) => api<RootMovePreview>(rootMovePreviewPath(resourceRef, selection!.targetRootFolderId, selection!.override, prepareEmpty), { signal }),
    enabled: open && selection !== null && !selection.pending && (!isAdmin || observe.isSuccess),
    staleTime: 0, refetchOnWindowFocus: false,
  });
  const operations = useQuery({
    queryKey: ["rename-operations", resourceRef],
    queryFn: ({ signal }) =>
      api<{ operations: RootMoveOperation[] }>(renameOperationsPath(resourceRef), { signal }),
    enabled: open,
    refetchInterval: (query) =>
      query.state.data?.operations.some((operation) => isPendingRenameOperation(operation.status))
        ? 2000
        : false,
  });

  const canMutate =
    open &&
    session.isSuccess &&
    observe.isSuccess &&
    mode.isSuccess &&
    canRunRenameMutation(session.data?.user.role, observe.data?.observe, mode.data?.semantics);
  const current =
    preview.isSuccess && !preview.isFetching && isRootMovePreviewCurrent(preview.data, selection)
      ? preview.data
      : null;
  const movable = movableRootMoveRows(current);
  const policyOnly = Boolean(current?.policyOnly && selection?.override && movable.length === 0);
  const canApply = canMutate || (prepareEmpty && Boolean(policyOnly && current?.destinationReview));
  const transferAllowed = policyOnly || rootMoveTransferAllowed(current?.transfer);
  const ready = canApplyRootMovePreview(current, selection) && (actionMode === "align" || (policy.isSuccess && !policy.isFetching));
  const authorityContext = JSON.stringify([session.data?.user.id, session.data?.user.role, observe.data?.observe, mode.data?.semantics]);
  const confirmationContext = rootMoveConfirmationContext(selection, current, authorityContext);
  const isConfirmed = confirmationContext !== null && confirmed === confirmationContext;
  const live = useRef({ open, selection, confirmed, confirmationContext, alive: true });
  live.current = { open, selection, confirmed, confirmationContext, alive: live.current.alive };
  useEffect(() => {
    live.current.alive = true;
    return () => { live.current.alive = false; };
  }, []);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["root-move-preview", resourceRef] });
    void queryClient.invalidateQueries({ queryKey: ["root-move-policy", resourceRef] });
    void queryClient.invalidateQueries({ queryKey: ["rename-operations", resourceRef] });
    void queryClient.invalidateQueries({ queryKey: ["rename-preview", resourceRef] });
  };
  const verifyAccess = async (actorId?: string, metadataOnly = false) => {
    const [freshSession, freshObserve, freshMode] = await Promise.all([
      session.refetch(),
      observe.refetch(),
      mode.refetch(),
    ]);
    if (
      !freshSession.isSuccess || !freshObserve.isSuccess || !freshMode.isSuccess ||
      (actorId !== undefined && freshSession.data?.user.id !== actorId) ||
      !(metadataOnly ? freshObserve.data?.observe === true && freshSession.data?.user.role === "admin" : canRunRenameMutation(
        freshSession.data?.user.role,
        freshObserve.data?.observe,
        freshMode.data?.semantics
      ))
    )
      throw new Error(GATE_MESSAGE());
  };

  const apply = useMutation({
    retry: false,
    mutationFn: async (scope: { selection: RootMoveSelection; preview: RootMovePreview; confirmation: string; actorId?: string }) => {
      const metadataOnly = Boolean(scope.preview.destinationReview);
      if (!(scope.preview.policyOnly === true && scope.selection.override && movableRootMoveRows(scope.preview).length === 0) && !rootMoveTransferAllowed(scope.preview.transfer)) throw new Error(t("rootMoveTransfer.blocked"));
      const assertCurrent = () => {
        if (!live.current.alive || !live.current.open || live.current.selection?.context !== scope.selection.context ||
          live.current.confirmationContext !== scope.confirmation || live.current.confirmed !== scope.confirmation)
          throw new Error(t("rootMovePolicy.changed"));
      };
      assertCurrent();
      await verifyAccess(scope.actorId, metadataOnly);
      assertCurrent();
      const freshPolicy = await policy.refetch();
      const freshSelection = rootMoveSelection(resourceRef, scope.selection.mode, scope.selection.slotKey,
        scope.selection.targetRootFolderId, freshPolicy.isSuccess ? freshPolicy.data : null);
      if (!freshSelection || freshSelection.context !== scope.selection.context || freshSelection.pending)
        throw new Error(t("rootMovePolicy.changed"));
      assertCurrent();
      const freshPreview = await api<RootMovePreview>(rootMovePreviewPath(resourceRef, freshSelection.targetRootFolderId, freshSelection.override, metadataOnly));
      if (!canApplyRootMovePreview(freshPreview, freshSelection) ||
        rootMoveConfirmationContext(freshSelection, freshPreview, authorityContext) !== scope.confirmation)
        throw new Error(t("rootMovePolicy.changed"));
      assertCurrent();
      const reviews: RootMoveReview[] = [];
      for (const row of movableRootMoveRows(freshPreview)) {
        const review = await api<RootMoveReview>(rootMoveReviewPath(resourceRef, freshSelection.targetRootFolderId, row.fileAssetId, freshSelection.override));
        if (!isRootMoveReviewCurrent(review, resourceRef, freshSelection.targetRootFolderId, row, freshSelection.override))
          throw new Error(t("moveRootFolder.aFileChangedSinceThe"));
        assertCurrent();
        reviews.push(review);
      }
      await verifyAccess(scope.actorId, metadataOnly);
      assertCurrent();
      if (metadataOnly) {
        return api<RootMoveApplyResult>("/library/empty-movie-root", {
          method: "POST",
          body: JSON.stringify({
            resourceRef, targetRootFolderId: freshSelection.targetRootFolderId,
            override: freshSelection.override, destinationReview: freshPreview.destinationReview,
          }),
        });
      }
      return api<RootMoveApplyResult>("/library/root-move-apply", {
        method: "POST", body: JSON.stringify(buildRootMoveApplyPayload(resourceRef, freshSelection.targetRootFolderId, reviews, freshSelection.override)),
      });
    },
    onSuccess: (result) => {
      setFeedback({
        kind: "success",
        message: result.queued.length === 0 ? t("rootMovePolicy.policyApplied") : (Boolean(result.queued.length === 1) ? t("moveRootFolder.fileMoveQueuedTogether", { length: result.queued.length }) : t("moveRootFolder.fileMovesQueuedTogether", { length: result.queued.length })),
      });
      setConfirmed(null);
    },
    onError: (error) =>
      setFeedback({ kind: "error", message: t("moveRootFolder.couldNotMoveFiles", { message: error.message }) }),
    onSettled: refresh,
  });
  const operation = useMutation({
    retry: false,
    mutationFn: async ({
      action,
      planId,
    }: {
      action: "resume" | "recover" | "cancel";
      planId: string;
    }) => {
      await verifyAccess();
      return api(`/library/rename-${action}`, {
        method: "POST",
        body: JSON.stringify({ planId }),
      });
    },
    onError: (error) => setFeedback({ kind: "error", message: error.message }),
    onSettled: refresh,
  });

  const moves = rootMoveOperations(operations.data?.operations);
  const busy = apply.isPending || operation.isPending;

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <UiIcon name="drive_file_move" />{t("moveRootFolder.moveToRootFolder")}</Button>
      <WorkspaceDialog
        open={open}
        onClose={() => {
          if (busy) return;
          setOpen(false);
          setConfirmed(null);
          setFeedback(null);
        }}
        closeDisabled={busy}
        title={t("moveRootFolder.moveToRootFolder2", { title })}
        description={t("rootMoveTransfer.description")}
        width="4xl"
      >
        <div className="space-y-4">
          <label className="block text-sm">
            <span className="mb-1 block text-ink-2">{t("rootMovePolicy.action")}</span>
            <select aria-label={t("rootMovePolicy.action")} className="w-full rounded-control border border-rule bg-raised px-2 py-1.5 text-xs"
              value={actionMode} disabled={busy}
              onChange={(event) => {
                setActionMode(event.target.value === "set" ? "set" : event.target.value === "inherit" ? "inherit" : "align");
                setConfirmed(null); setFeedback(null);
              }}>
              <option value="align">{t("rootMovePolicy.align")}</option>
              <option value="set" disabled={!policyView?.slots?.some((slot) => slot.editable)}>{t("rootMovePolicy.set")}</option>
              <option value="inherit" disabled={!policyView?.slots?.some((slot) => slot.editable)}>{t("rootMovePolicy.inherit")}</option>
            </select>
          </label>
          {policy.isError && <QueryErrorState error={policy.error} onRetry={() => void policy.refetch()} />}
          {actionMode !== "align" && policyView && <>
            <label className="block text-sm">
              <span className="mb-1 block text-ink-2">{t("rootMovePolicy.slot")}</span>
              <select aria-label={t("rootMovePolicy.slot")} className="w-full rounded-control border border-rule bg-raised px-2 py-1.5 text-xs"
                value={selectedSlotKey} disabled={busy || policy.isFetching}
                onChange={(event) => { setSlotKey(event.target.value); setConfirmed(null); setFeedback(null); }}>
                <option value="">{t("rootMovePolicy.chooseSlot")}</option>
                {policyView.slots.map((slot) => <option key={slot.key} value={slot.key} disabled={!slot.editable}>{slot.label}</option>)}
              </select>
            </label>
            {policyView.profile && <p className="text-xs text-ink-3">{t("rootMovePolicy.profile", { name: policyView.profile.name })}</p>}
            <p className="text-xs text-ink-2">{actionMode === "inherit" ? t("rootMovePolicy.inheritExplanation") : t("rootMovePolicy.setExplanation")}</p>
            {policyView.placement === "merged" && <p className="text-xs text-ink-2">{t("rootMovePolicy.merged")}</p>}
            {actionMode === "inherit" && !selection && <p role="status" className="text-xs text-warning">{t("rootMovePolicy.inheritedUnavailable")}</p>}
          </>}
          {policyView?.slots.some((slot) => slot.pending) && <p role="status" className="text-xs text-warning">{t("rootMovePolicy.pending")}</p>}
          <label className="block text-sm">
            <span className="mb-1 block text-ink-2">{t("moveRootFolder.targetRootFolder")}</span>
            <select
              aria-label={t("moveRootFolder.targetRootFolder")}
              className="w-full rounded-control border border-rule bg-raised px-2 py-1.5 text-xs"
              value={selection?.targetRootFolderId ?? targetId}
              disabled={busy || !roots.isSuccess || actionMode === "inherit"}
              onChange={(event) => {
                setTargetId(event.target.value);
                setConfirmed(null);
                setFeedback(null);
              }}
            >
              <option value="">{t("moveRootFolder.chooseARootFolder")}</option>
              {(roots.data?.rootFolders ?? []).map((root) => (
                <option key={root.id} value={root.id}>
                  {root.label} — {root.path}
                </option>
              ))}
            </select>
          </label>
          {roots.isError && (
            <QueryErrorState error={roots.error} onRetry={() => void roots.refetch()} />
          )}

          {selection && !selection.pending && preview.isPending && (
            <p role="status" className="text-sm text-ink-3">{t("moveRootFolder.calculatingTargetPathsFromCurrent")}</p>
          )}
          {selection && !selection.pending && preview.isError && (
            <QueryErrorState error={preview.error} onRetry={() => void preview.refetch()} />
          )}
          {current && (
            <>
              {policyOnly && <p role="status" className="text-sm text-ink-2">{t("rootMovePolicy.policyOnly")}</p>}
              {!policyOnly && <RootMoveTransferNotice transfer={current.transfer} />}
              <div className="flex flex-wrap gap-2 text-meta">
                <StateChip tone="info">{t("moveRootFolder.willMove", { length: movable.length })}</StateChip>
                <StateChip tone="success">
                  {t("moveRootFolder.alreadyThere", { length: current.rows.filter((row) => row.status === "unchanged").length })}</StateChip>
                <StateChip tone="warning">
                  {t("moveRootFolder.needReview", { length: current.rows.filter((row) => row.status === "needs_review").length })}</StateChip>
                <span className="self-center text-ink-3">
                  {(Boolean(current.totalFiles === 1) ? t("moveRootFolder.mappedFile", { totalFiles: current.totalFiles, value: current.truncated ? t("moveRootFolder.previewTruncatedNothingCanBe") : "" }) : t("moveRootFolder.mappedFiles", { totalFiles: current.totalFiles, value: current.truncated ? t("moveRootFolder.previewTruncatedNothingCanBe") : "" }))}
                </span>
              </div>
              <ul className="max-h-80 divide-y divide-rule overflow-auto rounded-control border border-rule">
                {current.rows.map((row) => (
                  <li key={row.fileAssetId} className="space-y-1 px-3 py-2 text-xs">
                    <div className="flex items-center gap-2">
                      <StateChip
                        tone={
                          row.status === "ready"
                            ? "info"
                            : row.status === "unchanged"
                              ? "success"
                              : "warning"
                        }
                      >
                        {row.status === "needs_review" ? t("moveRootFolder.needsReview") : row.status}
                      </StateChip>
                    </div>
                    <p className="break-all font-mono text-ink-3">{t("moveRootFolder.from", { currentPath: row.currentPath })}</p>
                    <p className="break-all font-mono text-ink">{t("moveRootFolder.to", { proposedPath: row.proposedPath ?? "—" })}</p>
                    {(row.companions ?? [])
                      .filter((companion) => companion.status !== "preserved")
                      .map((companion) => (
                        <p
                          key={companion.currentPath}
                          className="break-all pl-3 font-mono text-ink-3"
                        >
                          + {companion.currentPath} → {companion.proposedPath ?? t("moveRootFolder.needsReview")}
                        </p>
                      ))}
                    {row.warnings.map((warning) => (
                      <p key={warning} className="text-warning">
                        {warning}
                      </p>
                    ))}
                  </li>
                ))}
              </ul>
              {!canApply && <p className="text-xs text-ink-3">{GATE_MESSAGE()}</p>}
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={isConfirmed && transferAllowed}
                  disabled={!canApply || !ready || !transferAllowed || busy}
                  onChange={(event) => setConfirmed(event.target.checked ? confirmationContext : null)}
                />{policyOnly ? t("rootMovePolicy.confirmPolicyOnly", { label: current.targetRoot.label }) : (Boolean(movable.length === 1) ? t("moveRootFolder.iReviewedFileMoveTo", { length: movable.length, label: current.targetRoot.label }) : t("moveRootFolder.iReviewedFileMovesTo", { length: movable.length, label: current.targetRoot.label }))}</label>
              <Button
                disabled={!canApply || !ready || !transferAllowed || !isConfirmed || busy}
                onClick={() => { if (selection && confirmationContext) apply.mutate({ selection, preview: current, confirmation: confirmationContext, ...(session.data?.user.id ? { actorId: session.data.user.id } : {}) }); }}
              >
                <UiIcon name="drive_file_move" />
                {apply.isPending
                  ? t("moveRootFolder.reviewingAndQueueing")
                  : policyOnly ? t("rootMovePolicy.applyPolicy") : (Boolean(movable.length === 1) ? t("moveRootFolder.moveFile", { length: movable.length }) : t("moveRootFolder.moveFiles", { length: movable.length }))}
              </Button>
            </>
          )}
          {feedback && (
            <p
              role="status"
              className={feedback.kind === "error" ? "text-sm text-danger" : "text-sm text-success"}
            >
              {feedback.message}
            </p>
          )}

          {moves.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-label text-ink-2">{t("moveRootFolder.rootMoveOperations")}</h3>
              <ul className="divide-y divide-rule rounded-control border border-rule">
                {moves.map((move) => (
                  <li key={move.planId} className="space-y-1 px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <StateChip
                        tone={
                          move.status === "completed"
                            ? "success"
                            : move.status === "needs_review"
                              ? "warning"
                              : move.status === "cancelled"
                                ? "neutral"
                                : "importing"
                        }
                      >
                        {move.status.replace("_", " ")}
                      </StateChip>
                      <span className="font-mono text-ink-3">
                        → {move.rootMove?.targetRootPath}
                      </span>
                    </div>
                    {move.files[0] && (
                      <p className="break-all font-mono text-ink-3">{move.files[0].targetPath}</p>
                    )}
                    {operationError(move.error) && (
                      <p className="text-warning">{operationError(move.error)}</p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {canResumeRenameOperation(move.status) && (
                        <Button
                          variant="secondary"
                          disabled={!canMutate || busy}
                          onClick={() =>
                            operation.mutate({ action: "resume", planId: move.planId })
                          }
                        >{t("moveRootFolder.resume")}</Button>
                      )}
                      {canRecoverRenameOperation(move.status) && (
                        <Button
                          variant="secondary"
                          disabled={!canMutate || busy}
                          onClick={() =>
                            operation.mutate({ action: "recover", planId: move.planId })
                          }
                        >{t("moveRootFolder.recoverMetadata")}</Button>
                      )}
                      {canCancelRenameOperation(move.status) && (
                        <Button
                          variant="secondary"
                          disabled={!canMutate || busy}
                          onClick={() =>
                            operation.mutate({ action: "cancel", planId: move.planId })
                          }
                        >{t("moveRootFolder.cancel")}</Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </WorkspaceDialog>
    </>
  );
}
