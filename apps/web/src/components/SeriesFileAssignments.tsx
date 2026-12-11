import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UiIcon } from "./UiIcon.js";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  assignmentLabel,
  assignmentIntentChanged,
  assignmentInventoryPath,
  assignmentPath,
  assignmentSelectionPath,
  assignmentSelectionPayload,
  assignmentSelectionReviewPayload,
  assignmentTargetsPath,
  updateAssignmentSelection,
  type AssignmentSelectionReview,
  type AssignmentTargetPage,
  type AssignmentReviewBase,
  type AssignmentTargetBase,
  type AssignmentTarget,
  type PagedAssignmentInventory,
  type AssignmentFileSort,
} from "../lib/series-file-assignments.js";
import { Button, SelectInput, StateChip } from "./ui/index.js";
import { formatBytes } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

function AssignmentEditor<TTarget extends AssignmentTargetBase>({
  review,
  detailPath,
  queryKey,
  disabled,
  pending,
  onApply,
  onPreviewBusy,
  targetLabel,
  targetOwnerId,
  targetRegionLabel,
  legacyMappingLabel,
  noTargetsMessage,
}: {
  review: AssignmentReviewBase<TTarget>;
  detailPath: string;
  queryKey: readonly string[];
  disabled: boolean;
  pending: boolean;
  onApply: (
    preview: AssignmentSelectionReview<TTarget>,
    targetIds: string[],
    confirmed: boolean
  ) => void;
  onPreviewBusy: (busy: boolean) => void;
  targetLabel: (target: TTarget) => string;
  targetOwnerId: (target: TTarget) => string;
  targetRegionLabel: string;
  legacyMappingLabel: string;
  noTargetsMessage: string;
}) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState(review.currentTargetIds);
  const [knownTargets, setKnownTargets] = useState(review.targets);
  const [page, setPage] = useState(1);
  const [preview, setPreview] = useState<AssignmentSelectionReview<TTarget> | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const targets = useQuery({
    queryKey: [...queryKey, page],
    queryFn: ({ signal }) =>
      api<AssignmentTargetPage<TTarget>>(assignmentTargetsPath(detailPath, page), { signal }),
    refetchOnWindowFocus: false,
  });
  const clearPreview = () => {
    setPreview(null);
    setConfirmed(false);
  };
  const previewRequest = useMutation({
    mutationFn: async () => {
      if (disabled || pending || targets.isFetching)
        throw new Error(t("seriesFileAssignments.reloadCurrentAssignmentEvidenceBefore"));
      clearPreview();
      onPreviewBusy(true);
      const body = assignmentSelectionReviewPayload(selected);
      const snapshot = await api<AssignmentReviewBase<TTarget>>(`${detailPath}/review`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (snapshot.fileAssetId !== review.fileAssetId)
        throw new Error(t("seriesFileAssignments.theReviewBelongsToAnother"));
      const result = { review: snapshot, targetIds: body.targetIds };
      assignmentSelectionPayload(result, selected, true, true);
      return result;
    },
    onSuccess: (result) => setPreview(result),
    onSettled: () => onPreviewBusy(false),
  });
  const busy = pending || previewRequest.isPending;
  const locked = disabled || busy;
  const current = preview?.review ?? review;
  const labelForId = (id: string) => {
    const target =
      preview?.review.targets.find((entry) => entry.id === id) ??
      knownTargets.find((entry) => entry.id === id);
    return target ? targetLabel(target) : id;
  };
  const legacyMappings = current.currentEpisodeIds ?? current.currentEditionIds ?? [];
  const changed = assignmentIntentChanged(
    { ...current, targets: [...current.targets, ...knownTargets] },
    selected,
    targetOwnerId
  );
  const update = (ids: string[], target?: TTarget) => {
    if (locked) return;
    setSelected(ids);
    if (target)
      setKnownTargets((known) => [...known.filter((entry) => entry.id !== target.id), target]);
    clearPreview();
    previewRequest.reset();
  };
  const changePage = (nextPage: number) => {
    if (busy) return;
    clearPreview();
    previewRequest.reset();
    setPage(nextPage);
  };
  const reloadTargets = async () => {
    if (busy) return;
    changePage(1);
    await queryClient.invalidateQueries({ queryKey });
  };
  return (
    <section aria-label={t("seriesFileAssignments.fileAssignmentReview")} className="space-y-3 border-y border-rule py-4">
      <h3 className="text-sm font-semibold">{t("seriesFileAssignments.reviewFileAssignments")}</h3>
      <p className="break-all font-mono text-xs text-ink-2">{review.path}</p>
      <div
        role="region"
        aria-label={t("seriesFileAssignments.currentAssignments")}
        tabIndex={0}
        className="max-h-48 overflow-y-auto text-xs text-ink-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <p className="font-semibold">{t("seriesFileAssignments.currentAssignments")}</p>
        {current.currentTargetIds.length ? (
          <ul className="mt-1 space-y-1">
            {current.currentTargetIds.map((id) => (
              <li key={id} className="break-words">
                {labelForId(id)}
              </li>
            ))}
          </ul>
        ) : (
          <p>{legacyMappings.length ? legacyMappingLabel : t("seriesFileAssignments.detached")}</p>
        )}
      </div>
      {current.blockedReason ? (
        <p role="alert" className="text-sm text-danger">
          {current.blockedReason}
        </p>
      ) : null}
      <fieldset disabled={locked || targets.isFetching} className="min-w-0">
        <legend className="mb-2 text-xs font-semibold">{t("seriesFileAssignments.proposedAssignments")}</legend>
        <div
          key={page}
          role="region"
          aria-label={targetRegionLabel}
          aria-busy={targets.isFetching}
          tabIndex={0}
          className="max-h-64 overflow-y-auto border-y border-rule focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        >
          {(targets.data?.targets ?? []).map((target) => (
            <label
              key={target.id}
              className="flex items-start gap-2 border-b border-rule px-2 py-2 text-xs last:border-b-0"
            >
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-accent)]"
                aria-label={targetLabel(target)}
                checked={selected.includes(target.id)}
                disabled={
                  !selected.includes(target.id) &&
                  (target.available === false || selected.length >= 500)
                }
                onChange={(event) =>
                  update(updateAssignmentSelection(selected, target, event.target.checked), target)
                }
              />
              <span className="min-w-0 break-words">
                {targetLabel(target)}
                {target.available === false ? t("seriesFileAssignments.occupied") : ""}
              </span>
            </label>
          ))}
          {targets.isPending ? (
            <p role="status" className="py-3 text-xs">{t("seriesFileAssignments.loadingTargets")}</p>
          ) : null}
          {targets.isSuccess && !targets.data.targets.length ? (
            <p className="py-3 text-xs text-ink-2">{noTargetsMessage}</p>
          ) : null}
        </div>
      </fieldset>
      {targets.error ? (
        <p role="alert" className="text-sm text-danger">
          {targets.error.message}
        </p>
      ) : null}
      <nav aria-label={t("seriesFileAssignments.assignmentTargetPages")} className="flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          aria-label={t("seriesFileAssignments.previousTargetPage")}
          title={t("seriesFileAssignments.previousTargetPage")}
          disabled={busy || targets.isFetching || page <= 1}
          onClick={() => changePage(page - 1)}
        >
          <UiIcon name="chevron_left" />
        </Button>
        <span className="text-xs text-ink-2" aria-live="polite">
          {targets.data
            ? t("seriesFileAssignments.pageOfTargets", { page: targets.data.page, max: Math.max(1, Math.ceil(targets.data.totalTargets / targets.data.pageSize)), totalTargets: targets.data.totalTargets })
            : t("seriesFileAssignments.page", { page })}
        </span>
        <Button
          variant="ghost"
          aria-label={t("seriesFileAssignments.nextTargetPage")}
          title={t("seriesFileAssignments.nextTargetPage")}
          disabled={busy || targets.isFetching || !targets.data?.hasMore}
          onClick={() => changePage(page + 1)}
        >
          <UiIcon name="chevron_right" />
        </Button>
        <Button
          variant="ghost"
          disabled={busy || targets.isFetching}
          onClick={() => void reloadTargets()}
        >
          <UiIcon name="refresh" />{t("seriesFileAssignments.reloadTargets")}</Button>
      </nav>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="ghost"
          disabled={locked || selected.length === 0}
          onClick={() => update([])}
        >
          <UiIcon name="link_off" />{t("seriesFileAssignments.detachAll")}</Button>
        <span className="text-xs text-ink-2">{t("seriesFileAssignments.500Selected", { length: selected.length })}</span>
      </div>
      <div
        role="region"
        aria-label={t("seriesFileAssignments.selectedAssignments")}
        tabIndex={0}
        className="max-h-48 overflow-y-auto text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <ul>
          {selected.map((id) => (
            <li key={id} className="flex items-center justify-between gap-2 py-1">
              <span className="min-w-0 break-words">{labelForId(id)}</span>
              <Button
                variant="ghost"
                disabled={locked}
                aria-label={t("seriesFileAssignments.remove", { labelForId: labelForId(id) })}
                title={t("seriesFileAssignments.remove", { labelForId: labelForId(id) })}
                onClick={() => update(selected.filter((entry) => entry !== id))}
              >
                <UiIcon name="close" />
              </Button>
            </li>
          ))}
        </ul>
        {!selected.length ? <p>{t("seriesFileAssignments.detachFile")}</p> : null}
      </div>
      {previewRequest.error ? (
        <p role="alert" className="text-sm text-danger">
          {previewRequest.error.message}
        </p>
      ) : null}
      <Button
        variant="secondary"
        disabled={locked || targets.isFetching || !targets.isSuccess}
        onClick={() => previewRequest.mutate()}
      >
        <UiIcon name="link" />
        {previewRequest.isPending ? t("seriesFileAssignments.reviewingSelection") : t("seriesFileAssignments.reviewSelection")}
      </Button>
      {preview ? (
        <p role="status" className="text-xs">{t("seriesFileAssignments.selectionReviewedAssignments", { length: preview.targetIds.length })}</p>
      ) : null}
      <label className="flex items-start gap-2 text-xs">
        <input
          type="checkbox"
          checked={confirmed}
          disabled={locked || targets.isFetching || !preview}
          onChange={(event) => setConfirmed(event.target.checked)}
          className="h-4 w-4 shrink-0 accent-[var(--color-accent)]"
        />
        <span>
          {selected.length
            ? t("seriesFileAssignments.iConfirmTheseFileAssignments")
            : t("seriesFileAssignments.iConfirmDetachingThisFile")}
        </span>
      </label>
      <Button
        disabled={locked || targets.isFetching || !preview || !confirmed || !changed}
        onClick={() => {
          if (preview) onApply(preview, selected, confirmed);
        }}
      >
        <UiIcon name="link" />
        {pending ? t("seriesFileAssignments.applying") : t("seriesFileAssignments.applyAssignments")}
      </Button>
    </section>
  );
}

interface FileAssignmentsManagerProps<TTarget extends AssignmentTargetBase> {
  domain: "series" | "movie";
  itemId: string;
  itemLabel: string;
  pathFor: (fileAssetId?: string) => string;
  targetLabel: (target: TTarget) => string;
  targetOwnerId: (target: TTarget) => string;
  targetRegionLabel: string;
  legacyMappingLabel: string;
  noTargetsMessage: string;
  mutationsDisabled?: boolean;
  onChanged: () => void;
  onBusyChange: (busy: boolean) => void;
  /** FS100: open with this file's assignment review already chosen (from an episode's details). */
  initialFileId?: string | null;
}

export function FileAssignmentsManager<TTarget extends AssignmentTargetBase>({
  domain,
  itemId,
  itemLabel,
  pathFor,
  targetLabel,
  targetOwnerId,
  targetRegionLabel,
  legacyMappingLabel,
  noTargetsMessage,
  mutationsDisabled,
  onChanged,
  onBusyChange,
  initialFileId,
}: FileAssignmentsManagerProps<TTarget>) {
  const queryClient = useQueryClient();
  const [fileId, setFileId] = useState<string | null>(initialFileId ?? null);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [order, setOrder] = useState<AssignmentFileSort>("path");
  const [page, setPage] = useState(1);
  const session = useSession();
  const [reviewing, setReviewing] = useState(false);
  const observe = useObserveMode();
  const inventory = useQuery({
    queryKey: [`${domain}-file-assignments`, itemId, page, order, "selection"],
    queryFn: ({ signal }) =>
      api<PagedAssignmentInventory<TTarget>>(
        assignmentInventoryPath(pathFor(), page, order, "selection"),
        {
          signal,
        }
      ),
    refetchOnWindowFocus: false,
  });
  const detail = useQuery({
    queryKey: [`${domain}-file-assignment`, itemId, fileId, "selection"],
    queryFn: ({ signal }) =>
      api<AssignmentReviewBase<TTarget>>(assignmentSelectionPath(pathFor(fileId!)), { signal }),
    enabled: fileId !== null,
    refetchOnWindowFocus: false,
    staleTime: 0,
  });
  const authorized =
    !mutationsDisabled &&
    session.isSuccess &&
    !session.isFetching &&
    session.data?.user.role === "admin" &&
    observe.isSuccess &&
    !observe.isStale &&
    observe.data.observe === false;
  const review = detail.isSuccess && detail.data.fileAssetId === fileId ? detail.data : null;
  const disabled =
    !authorized ||
    invalid ||
    detail.isFetching ||
    inventory.isFetching ||
    inventory.data?.truncated !== false ||
    !review ||
    review.truncated ||
    !!review.blockedReason;
  const apply = useMutation({
    mutationFn: async ({
      preview,
      targetIds,
      confirmed,
    }: {
      preview: AssignmentSelectionReview<TTarget>;
      targetIds: string[];
      confirmed: boolean;
    }) => {
      if (!review || disabled || reviewing || preview.review.fileAssetId !== fileId)
        throw new Error(t("seriesFileAssignments.reloadTheCurrentAssignmentsBefore"));
      const body = assignmentSelectionPayload(preview, targetIds, confirmed, authorized);
      onBusyChange(true);
      return api(pathFor(review.fileAssetId), {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => {
      setFileId(null);
      setNotice(t("residual.file_assignments_updated_media_bytes_were_not_change_ec60e9"));
      void queryClient.invalidateQueries({ queryKey: [`${domain}-file-assignments`, itemId] });
      void queryClient.invalidateQueries({ queryKey: ["media-history", `${domain}:${itemId}`] });
      void queryClient.invalidateQueries({ queryKey: ["activity"] });
      onChanged();
    },
    onError: () => {
      setInvalid(true);
    },
    onSettled: () => onBusyChange(false),
  });
  const busy = apply.isPending || reviewing;
  const reload = async () => {
    if (busy) return;
    setFileId(null);
    setPage(1);
    setInvalid(false);
    setNotice(null);
    apply.reset();
    await queryClient.invalidateQueries({ queryKey: [`${domain}-file-assignment`, itemId] });
    await queryClient.invalidateQueries({ queryKey: [`${domain}-assignment-targets`, itemId] });
    await queryClient.invalidateQueries({ queryKey: [`${domain}-file-assignments`, itemId] });
  };
  const changePage = (nextPage: number) => {
    if (busy) return;
    setFileId(null);
    setNotice(null);
    setPage(nextPage);
  };
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("seriesFileAssignments.files", { itemLabel })}</h3>
        <Button
          variant="ghost"
          disabled={busy || inventory.isFetching}
          onClick={() => void reload()}
        >
          <UiIcon name="refresh" />{t("seriesFileAssignments.reloadFiles")}</Button>
      </div>
      {!authorized ? (
        <p className="text-xs text-ink-2">{t("seriesFileAssignments.readOnlyAdministratorAccessWith")}</p>
      ) : null}
      <label className="block max-w-64 text-xs text-ink-2">{t("seriesFileAssignments.sortFiles")}<SelectInput
          value={order}
          disabled={busy}
          onChange={(event) => {
            if (busy) return;
            changePage(1);
            setOrder(event.target.value as AssignmentFileSort);
          }}
        >
          <option value="path">{t("seriesFileAssignments.path")}</option>
          <option value="size-desc">{t("seriesFileAssignments.fileSizeLargestFirst")}</option>
          <option value="size-asc">{t("seriesFileAssignments.fileSizeSmallestFirst")}</option>
        </SelectInput>
      </label>
      {notice ? (
        <p role="status" className="text-sm">
          {notice}
        </p>
      ) : null}
      {inventory.isPending ? (
        <p role="status" className="text-sm">{t("seriesFileAssignments.loadingFiles")}</p>
      ) : null}
      {inventory.error ? (
        <p role="alert" className="text-sm text-danger">
          {inventory.error.message}
        </p>
      ) : null}
      {inventory.data?.truncated ? (
        <p role="alert" className="text-sm text-danger">{t("seriesFileAssignments.assignmentEvidenceIsIncompleteAssignment")}</p>
      ) : null}
      {inventory.isSuccess && inventory.data.totalFiles === 0 ? (
        <p className="py-4 text-sm text-ink-2">{t("seriesFileAssignments.noFilesRegisteredForThis", { itemLabel })}</p>
      ) : null}
      <div
        key={`${page}:${order}`}
        role="region"
        aria-label={t("seriesFileAssignments.fileInventory", { itemLabel })}
        aria-busy={inventory.isFetching}
        tabIndex={0}
        className="max-h-72 overflow-y-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <ul className="divide-y divide-rule">
          {(inventory.data?.files ?? []).map((file) => (
            <li key={file.fileAssetId} className="flex items-start gap-3 py-3">
              <div className="min-w-0 flex-1">
                <p className="break-all font-mono text-xs">{file.path}</p>
                <p className="mt-1 text-xs text-ink-2">{formatBytes(file.sizeBytes)}</p>
                <StateChip tone={file.detached ? "neutral" : "info"}>
                  {file.detached ? t("seriesFileAssignments.detached") : t("seriesFileAssignments.assigned")}
                </StateChip>
              </div>
              <Button
                variant="secondary"
                disabled={invalid || busy || inventory.isFetching || inventory.data?.truncated}
                onClick={() => {
                  setFileId(file.fileAssetId);
                  setEditorGeneration((value) => value + 1);
                  setInvalid(false);
                  setNotice(null);
                  apply.reset();
                }}
              >
                <UiIcon name="link" />{t("seriesFileAssignments.review")}</Button>
            </li>
          ))}
        </ul>
      </div>
      <nav aria-label={t("seriesFileAssignments.fileInventoryPages")} className="flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          aria-label={t("seriesFileAssignments.previousFilePage")}
          title={t("seriesFileAssignments.previousFilePage")}
          disabled={busy || inventory.isFetching || page <= 1}
          onClick={() => changePage(page - 1)}
        >
          <UiIcon name="chevron_left" />
        </Button>
        <span className="text-xs text-ink-2" aria-live="polite">
          {inventory.data
            ? t("seriesFileAssignments.pageOf", { page: inventory.data.page, max: Math.max(1, Math.ceil(inventory.data.totalFiles / inventory.data.pageSize)), totalFiles: inventory.data.totalFiles, value: inventory.data.totalFiles === 1 ? t("seriesFileAssignments.file") : t("seriesFileAssignments.files2") })
            : t("seriesFileAssignments.page", { page })}
        </span>
        <Button
          variant="ghost"
          aria-label={t("seriesFileAssignments.nextFilePage")}
          title={t("seriesFileAssignments.nextFilePage")}
          disabled={busy || inventory.isFetching || !inventory.data?.hasMore}
          onClick={() => changePage(page + 1)}
        >
          <UiIcon name="chevron_right" />
        </Button>
      </nav>
      {fileId && detail.isPending ? (
        <p role="status" className="text-sm">{t("seriesFileAssignments.loadingAssignments")}</p>
      ) : null}
      {fileId && detail.error ? (
        <p role="alert" className="text-sm text-danger">
          {detail.error.message}
        </p>
      ) : null}
      {apply.error ? (
        <p role="alert" className="border-l-4 border-danger px-3 py-2 text-sm">
          {t("seriesFileAssignments.reloadFilesBeforeRetrying", { message: apply.error.message })}</p>
      ) : null}
      {review ? (
        <AssignmentEditor
          key={`${fileId}:${review.revision}:${detail.dataUpdatedAt}:${editorGeneration}`}
          review={review}
          detailPath={pathFor(review.fileAssetId)}
          queryKey={[`${domain}-assignment-targets`, itemId, review.fileAssetId]}
          disabled={disabled}
          pending={apply.isPending}
          targetLabel={targetLabel}
          targetOwnerId={targetOwnerId}
          targetRegionLabel={targetRegionLabel}
          legacyMappingLabel={legacyMappingLabel}
          noTargetsMessage={noTargetsMessage}
          onPreviewBusy={(value) => {
            setReviewing(value);
            onBusyChange(value);
          }}
          onApply={(preview, targetIds, confirmed) =>
            apply.mutate({ preview, targetIds, confirmed })
          }
        />
      ) : null}
    </div>
  );
}

export function SeriesFileAssignments({
  seriesId,
  mutationsDisabled,
  onChanged,
  onBusyChange,
  initialFileId,
}: {
  seriesId: string;
  mutationsDisabled: boolean;
  onChanged: () => void;
  onBusyChange: (busy: boolean) => void;
  /** FS100: the file to review first */
  initialFileId?: string | null;
}) {
  return (
    <FileAssignmentsManager<AssignmentTarget>
      initialFileId={initialFileId ?? null}
      domain="series"
      itemId={seriesId}
      itemLabel="Series"
      pathFor={(fileAssetId) => assignmentPath(seriesId, fileAssetId)}
      targetLabel={assignmentLabel}
      targetOwnerId={(target) => target.episodeId}
      targetRegionLabel={t("residual.available_episode_representations_c29928")}
      legacyMappingLabel={t("residual.legacy_episode_mapping_c16117")}
      noTargetsMessage={t("residual.no_representation_targets_available_6169a0")}
      mutationsDisabled={mutationsDisabled}
      onChanged={onChanged}
      onBusyChange={onBusyChange}
    />
  );
}
