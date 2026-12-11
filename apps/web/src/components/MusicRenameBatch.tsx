import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager } from "@tanstack/react-query";
import { UiIcon } from "./UiIcon.js";
import type { MusicRenameBatchAck, MusicRenameBatchReview } from "@mediarr/contracts";
import { api } from "../lib/api.js";
import { canReviewRenameRow } from "../lib/rename-actions.js";
import {
  musicRenameBatchApplyPayload,
  musicRenameBatchReviewPath,
  parseMusicRenameBatchAck,
  parseMusicRenameBatchReview,
} from "../lib/music-rename-batch.js";
import type { RenamePreviewRow } from "./PreviewRename.js";
import { Button } from "./ui/index.js";
import { JobFeedback } from "./JobFeedback.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

export function MusicRenameBatch({
  resourceRef,
  mode,
  organizationRevision,
  rows,
  scopeKey,
  canMutate,
  isCurrent,
  verifyAccess,
  onBusy,
  onQueued,
  onBack,
}: {
  resourceRef: string;
  mode?: "organize";
  organizationRevision?: string;
  rows: RenamePreviewRow[];
  scopeKey: string;
  canMutate: boolean;
  isCurrent: () => boolean;
  verifyAccess: () => Promise<void>;
  onBusy: (busy: boolean) => void;
  onQueued: () => void;
  onBack: () => void;
}) {
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const connectivityGeneration = useRef(0);
  const [connectionLost, setConnectionLost] = useState(!isOnline());
  const [selection, setSelection] = useState<{ scope: string; ids: string[] }>({
    scope: scopeKey,
    ids: [],
  });
  const [review, setReview] = useState<{
    scope: string;
    connectivity: number;
    value: MusicRenameBatchReview;
  } | null>(null);
  const [ack, setAck] = useState<MusicRenameBatchAck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const latch = useRef(false);
  const live = useRef({ mounted: true, resourceRef, scopeKey, isCurrent, verifyAccess });
  live.current = { ...live.current, resourceRef, scopeKey, isCurrent, verifyAccess };
  useEffect(() => {
    live.current.mounted = true;
    return () => {
      live.current.mounted = false;
      onBusy(false);
    };
  }, [onBusy]);
  useEffect(
    () =>
      onlineManager.subscribe((connected) => {
        if (connected) return;
        connectivityGeneration.current += 1;
        setSelection({ scope: live.current.scopeKey, ids: [] });
        setReview(null);
        setConnectionLost(true);
      }),
    []
  );
  const selected = online && selection.scope === scopeKey ? selection.ids : [];
  const currentReview =
    online && review?.scope === scopeKey && review.connectivity === connectivityGeneration.current
      ? review.value
      : null;
  const available = rows.filter((row) => canReviewRenameRow(false, row));
  const currentAck = ack?.resourceRef === resourceRef ? ack : null;
  const current = (scope: string, connectivity: number) =>
    isOnline() &&
    connectivityGeneration.current === connectivity &&
    live.current.mounted &&
    live.current.scopeKey === scope &&
    live.current.isCurrent();
  const resultCurrent = () => live.current.mounted && live.current.resourceRef === resourceRef;
  const run = async (apply: boolean) => {
    const connectivity = connectivityGeneration.current;
    if (
      latch.current ||
      !current(scopeKey, connectivity) ||
      (apply && (!canMutate || !currentReview))
    )
      return;
    const scope = scopeKey;
    const selectedRows = available.filter((row) => selected.includes(row.fileAssetId));
    if (!selectedRows.length || selectedRows.length !== selected.length || selected.length > 25)
      return;
    const reviewed = currentReview;
    latch.current = true;
    setBusy(true);
    onBusy(true);
    setError(null);
    if (!apply) setReview(null);
    try {
      if (apply) await live.current.verifyAccess();
      if (!current(scope, connectivity))
        throw new Error(t("musicRenameBatch.theSelectionChangedReviewThe"));
      const value = await api<unknown>(
        musicRenameBatchReviewPath(resourceRef, selected, mode, organizationRevision)
      );
      const fresh = parseMusicRenameBatchReview(
        value,
        resourceRef,
        selectedRows,
        mode,
        organizationRevision
      );
      if (!current(scope, connectivity))
        throw new Error(t("musicRenameBatch.theSelectionChangedReviewThe"));
      if (!apply) {
        setReview({ scope, connectivity, value: fresh });
        return;
      }
      if (!reviewed || JSON.stringify(fresh) !== JSON.stringify(reviewed))
        throw new Error(t("musicRenameBatch.theReviewedBatchChangedReview"));
      await live.current.verifyAccess();
      if (!current(scope, connectivity))
        throw new Error(t("musicRenameBatch.theSelectionChangedReviewThe"));
      const response = await api<unknown>("/library/music-rename-batch-apply", {
        method: "POST",
        body: JSON.stringify(musicRenameBatchApplyPayload(reviewed)),
      });
      const receipt = parseMusicRenameBatchAck(response, reviewed);
      if (resultCurrent()) {
        setAck(receipt);
        setReview(null);
        onQueued();
      }
    } catch (cause) {
      if (resultCurrent()) {
        setError(cause instanceof Error ? cause.message : t("residual.batch_rename_failed_ff5518"));
        setReview(null);
      }
    } finally {
      latch.current = false;
      if (live.current.mounted) {
        setBusy(false);
        onBusy(false);
      }
    }
  };
  return (
    <section
      className="space-y-4"
      aria-label={mode ? t("musicRenameBatch.musicFolderOrganization") : t("musicRenameBatch.musicBatchRename")}
    >
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={onBack} disabled={busy}>
          <UiIcon name="arrow_back" />{t("musicRenameBatch.backToFiles")}</Button>
        <span className="text-sm text-ink-2">{t("musicRenameBatch.selected25Maximum", { length: selected.length })}</span>
      </div>
      {(!online || connectionLost) && (
        <p role="status" className="border-l-2 border-warning pl-3 text-sm text-ink">{t("musicRenameBatch.connectionLostSelectAndReview")}</p>
      )}
      {available.length > 0 && available.length <= 25 && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            disabled={busy || !online}
            checked={selected.length === available.length}
            onChange={(event) => {
              if (!isOnline()) return;
              setConnectionLost(false);
              setSelection({
                scope: scopeKey,
                ids: event.target.checked ? available.map((row) => row.fileAssetId) : [],
              });
              setReview(null);
              setError(null);
            }}
          />{t("musicRenameBatch.selectAllReadyFiles")}</label>
      )}
      {error && (
        <p role="alert" className="border-l-2 border-danger pl-3 text-sm text-danger">
          {error}
        </p>
      )}
      <div className="divide-y divide-rule border-y border-rule">
        {available.map((row) => (
          <label key={row.fileAssetId} className="flex items-start gap-3 py-3 text-sm">
            <input
              type="checkbox"
              className="mt-1 shrink-0"
              checked={selected.includes(row.fileAssetId)}
              disabled={
                busy || !online || (!selected.includes(row.fileAssetId) && selected.length >= 25)
              }
              aria-label={t("musicRenameBatch.select", { pop: row.currentPath.replaceAll("\\", "/").split("/").pop() })}
              onChange={(event) => {
                if (!isOnline()) return;
                setConnectionLost(false);
                setSelection({
                  scope: scopeKey,
                  ids: event.target.checked
                    ? [...selected, row.fileAssetId]
                    : selected.filter((id) => id !== row.fileAssetId),
                });
                setReview(null);
                setError(null);
              }}
            />
            <span className="min-w-0 flex-1 space-y-1">
              <span className="block break-all font-mono text-xs text-ink-3">
                {row.currentPath}
              </span>
              <span className="block break-all font-mono text-xs text-ink">{row.proposedPath}</span>
            </span>
          </label>
        ))}
      </div>
      {available.length === 0 && (
        <p className="text-sm text-ink-3">{t("musicRenameBatch.noFilesReadyFor", { value: mode ? t("musicRenameBatch.organization") : t("musicRenameBatch.rename") })}</p>
      )}
      {currentReview && (
        <p className="text-sm text-ink">{t("musicRenameBatch.filesVerified", { length: currentReview.rows.length })}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          disabled={busy || !online || selected.length === 0 || !isCurrent()}
          onClick={() => void run(false)}
        >
          <UiIcon name="checklist" />{t("musicRenameBatch.reviewSelected")}</Button>
        {currentReview && (
          <Button
            disabled={busy || !online || !canMutate || !isCurrent()}
            onClick={() => void run(true)}
          >
            <UiIcon name="check" />
            {mode ? t("musicRenameBatch.organize") : t("musicRenameBatch.apply")} {currentReview.rows.length}{" "}
            {mode
              ? currentReview.rows.length === 1
                ? t("musicRenameBatch.file")
                : t("musicRenameBatch.files")
              : currentReview.rows.length === 1
                ? t("musicRenameBatch.rename")
                : t("musicRenameBatch.renames")}
          </Button>
        )}
      </div>
      {currentAck && (
        <div aria-label={t("musicRenameBatch.batchRenameJobs")} className="min-w-0 break-all">
          {currentAck.operations.map((operation) => (
            <JobFeedback
              key={operation.jobId}
              jobId={operation.jobId}
              label={
                rows
                  .find((row) => row.fileAssetId === operation.fileAssetId)
                  ?.proposedPath?.replaceAll("\\", "/")
                  .split("/")
                  .pop() ?? t("musicRenameBatch.renameJob")
              }
              refreshKey="rename-preview"
              secondRefreshKey="rename-operations"
            />
          ))}
        </div>
      )}
    </section>
  );
}
