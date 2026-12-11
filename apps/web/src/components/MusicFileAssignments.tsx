import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import {
  currentMusicAssignmentPayload,
  musicAssignmentFailure,
  musicAssignmentPayload,
  musicFilePath,
  musicInventoryPath,
  musicSelection,
  musicTrackLabel,
  parseMusicAssignmentAck,
  parseMusicAssignmentReview,
  parseMusicInventory,
  parseMusicTargetPage,
  sameMusicSelection,
  type MusicAssignmentReview,
  type MusicAssignmentTarget,
  type MusicFileSort,
} from "../lib/music-file-assignments.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { UiIcon } from "./UiIcon.js";
import { Button, SelectInput } from "./ui/index.js";
import { t, t as tr } from "../i18n/messages.js";

function Pager({
  page,
  total,
  more,
  busy,
  label,
  change,
}: {
  page: number;
  total: number;
  more: boolean;
  busy: boolean;
  label: string;
  change: (page: number) => void;
}) {
  return (
    <nav aria-label={label} className="flex items-center gap-2 text-xs">
      <Button
        variant="ghost"
        title={tr("musicFileAssignments.previous", { label })}
        aria-label={tr("musicFileAssignments.previous", { label })}
        disabled={busy || page <= 1}
        onClick={() => change(page - 1)}
      >
        <UiIcon name="chevron_left" />
      </Button>
      <span>{tr("musicFileAssignments.pageOf", { page, max: Math.max(1, Math.ceil(total / 100)) })}
      </span>
      <Button
        variant="ghost"
        title={tr("musicFileAssignments.next", { label })}
        aria-label={tr("musicFileAssignments.next", { label })}
        disabled={busy || !more}
        onClick={() => change(page + 1)}
      >
        <UiIcon name="chevron_right" />
      </Button>
    </nav>
  );
}

export function MusicFileAssignments({
  albumId,
  albumTitle,
  onClose,
}: {
  albumId: string;
  albumTitle: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<MusicFileSort>("path");
  const [fileId, setFileId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const inventory = useQuery({
    queryKey: ["music-file-assignments", albumId, page, sort],
    queryFn: async ({ signal }) =>
      parseMusicInventory(
        await api<unknown>(musicInventoryPath(albumId, page, sort), { signal }),
        albumId,
        page
      ),
    retry: false,
    refetchOnWindowFocus: false,
  });
  function activity(value: boolean) {
    busyRef.current = value;
    setBusy(value);
  }
  function reload() {
    if (busyRef.current) return;
    setFileId(null);
    setPage(1);
    void qc.invalidateQueries({ queryKey: ["music-file-assignments", albumId] });
  }
  return (
    <WorkspaceDialog
      open
      title={tr("musicFileAssignments.musicFileAssignments")}
      width="3xl"
      onClose={() => {
        if (!busyRef.current) onClose();
      }}
    >
      <p className="mb-3 break-words text-sm font-medium">{albumTitle}</p>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-2">
        <label className="flex items-center gap-2 text-sm">
          <span className="whitespace-nowrap">{tr("musicFileAssignments.sortFiles")}</span>
          <SelectInput
            aria-label={tr("musicFileAssignments.sortFiles")}
            disabled={busy || inventory.isFetching}
            value={sort}
            onChange={(event) => {
              setSort(event.target.value as MusicFileSort);
              setPage(1);
              setFileId(null);
            }}
          >
            <option value="path">{tr("musicFileAssignments.fileName")}</option>
            <option value="size-desc">{tr("musicFileAssignments.largestFirst")}</option>
            <option value="size-asc">{tr("musicFileAssignments.smallestFirst")}</option>
          </SelectInput>
        </label>
        <Button
          variant="ghost"
          title={tr("musicFileAssignments.reloadFiles")}
          aria-label={tr("musicFileAssignments.reloadFiles")}
          disabled={busy || inventory.isFetching}
          onClick={reload}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>
      {inventory.isPending && (
        <p role="status" className="py-3 text-sm">{tr("musicFileAssignments.loadingFiles")}</p>
      )}
      {inventory.isError && (
        <p role="alert" className="py-3 text-sm text-danger">{tr("musicFileAssignments.filesCouldNotBeLoaded")}</p>
      )}
      {inventory.data && !inventory.isError && (
        <>
          <div
            role="region"
            aria-label={tr("musicFileAssignments.albumFiles")}
            tabIndex={0}
            className="max-h-60 overflow-y-auto outline-offset-2"
          >
            {!inventory.data.files.length && (
              <p className="py-4 text-sm text-ink-2">{tr("musicFileAssignments.noRecordedFiles")}</p>
            )}
            {inventory.data.files.map((file) => (
              <div
                key={file.fileAssetId}
                className="flex items-center gap-3 border-b border-rule py-2 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <span className="block break-all">{file.fileName}</span>
                  <span className="text-xs text-ink-2">
                    {file.sizeBytes === null
                      ? tr("musicFileAssignments.sizeUnknown")
                      : formatBytes(file.sizeBytes)}
                    {file.missing ? tr("musicFileAssignments.missing") : file.detached ? tr("musicFileAssignments.detached") : tr("musicFileAssignments.linked")}
                  </span>
                </div>
                <Button
                  variant="secondary"
                  disabled={busy || inventory.isFetching}
                  aria-label={tr("musicFileAssignments.review2", { fileName: file.fileName })}
                  aria-pressed={fileId === file.fileAssetId}
                  onClick={() => setFileId(file.fileAssetId)}
                >{tr("musicFileAssignments.review")}</Button>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="text-xs text-ink-2">{tr("musicFileAssignments.files", { totalFiles: inventory.data.totalFiles })}</span>
            <Pager
              label={tr("musicFileAssignments.filePage")}
              page={page}
              total={inventory.data.totalFiles}
              more={inventory.data.hasMore}
              busy={busy || inventory.isFetching}
              change={(next) => {
                setPage(next);
                setFileId(null);
              }}
            />
          </div>
          {!inventory.data.access.canEdit && (
            <p className="text-sm text-ink-2">
              {inventory.data.access.reason ?? tr("musicFileAssignments.readOnlyAccess")}
            </p>
          )}
        </>
      )}
      {fileId && (
        <AssignmentEditor
          key={fileId}
          albumId={albumId}
          fileId={fileId}
          inventoryAllowed={
            inventory.isSuccess && !inventory.isError && inventory.data.access.canEdit
          }
          activity={activity}
        />
      )}
    </WorkspaceDialog>
  );
}

function AssignmentEditor({
  albumId,
  fileId,
  inventoryAllowed,
  activity,
}: {
  albumId: string;
  fileId: string;
  inventoryAllowed: boolean;
  activity: (busy: boolean) => void;
}) {
  const session = useSession();
  const qc = useQueryClient();
  const path = musicFilePath(albumId, fileId);
  const [selected, setSelected] = useState<string[]>([]);
  const [labels, setLabels] = useState<Record<string, MusicAssignmentTarget>>({});
  const [page, setPage] = useState(1);
  const [preview, setPreview] = useState<MusicAssignmentReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const alive = useRef(false);
  const generation = useRef(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshBlocked, setRefreshBlocked] = useState(false);
  const detail = useQuery({
    queryKey: ["music-file-assignment", albumId, fileId],
    queryFn: async ({ signal }) =>
      parseMusicAssignmentReview(
        await api<unknown>(`${path}?reviewMode=selection`, { signal }),
        albumId,
        fileId
      ),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const targets = useQuery({
    queryKey: ["music-file-targets", albumId, fileId, detail.data?.editionId, page],
    enabled: !!detail.data && !detail.isError,
    queryFn: async ({ signal }) =>
      parseMusicTargetPage(
        await api<unknown>(`${path}/targets?page=${page}&pageSize=100`, { signal }),
        detail.data!,
        page
      ),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const latest = useRef({
    actor: session.data?.user.id,
    role: session.data?.user.role,
    inventoryAllowed,
  });
  latest.current = {
    actor: session.data?.user.id,
    role: session.data?.user.role,
    inventoryAllowed,
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
    };
  }, []);
  useEffect(() => {
    generation.current++;
    setPreview(null);
    setConfirmed(false);
  }, [session.data?.user.id, session.data?.user.role, inventoryAllowed]);
  useEffect(() => {
    setSelected(detail.data?.currentTargetIds ?? []);
    setPreview(null);
    setConfirmed(false);
    setLabels(Object.fromEntries((detail.data?.targets ?? []).map((t) => [t.id, t])));
  }, [detail.data, detail.dataUpdatedAt]);
  useEffect(() => {
    setPreview(null);
    setConfirmed(false);
    if (targets.data)
      setLabels((old) => ({
        ...old,
        ...Object.fromEntries(targets.data.targets.map((t) => [t.id, t])),
      }));
  }, [targets.data, targets.dataUpdatedAt]);
  const view = detail.data;
  const allowed =
    inventoryAllowed &&
    session.isSuccess &&
    !session.isError &&
    session.data?.user.role === "admin" &&
    !!view?.access.canEdit &&
    !view.missing &&
    !view.truncated &&
    !view.blockedReason &&
    !detail.isError &&
    !refreshBlocked &&
    !!targets.data?.access.canEdit &&
    !targets.isError;
  function clearReview() {
    setPreview(null);
    setConfirmed(false);
  }
  function begin() {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    activity(true);
    return true;
  }
  function end() {
    locked.current = false;
    activity(false);
    if (alive.current) setBusy(false);
  }
  async function readPreview(ids: string[]) {
    return parseMusicAssignmentReview(
      await api<unknown>(`${path}/review`, {
        method: "POST",
        body: JSON.stringify({ targetIds: musicSelection(ids) }),
      }),
      albumId,
      fileId
    );
  }
  async function reviewSelection() {
    if (!allowed || !view || !begin()) return;
    const started = generation.current;
    clearReview();
    setNotice(null);
    try {
      const result = await readPreview(selected);
      musicAssignmentPayload(result, selected);
      if (
        result.editionId !== view.editionId ||
        !sameMusicSelection(result.currentTargetIds, view.currentTargetIds)
      )
        throw new Error(tr("musicFileAssignments.changedScope"));
      if (alive.current && started === generation.current) {
        setLabels((old) => ({
          ...old,
          ...Object.fromEntries(result.targets.map((t) => [t.id, t])),
        }));
        setPreview(result);
      }
    } catch (error) {
      if (alive.current)
        setNotice(
          error instanceof ApiRequestError
            ? musicAssignmentFailure(error.status)
            : t("residual.selection_could_not_be_reviewed_reload_current_assig_1a136a")
        );
    } finally {
      end();
    }
  }
  async function refresh() {
    const results = await Promise.allSettled(
      [
        "music-file-assignments",
        "music-file-targets",
        "artist",
        "music-track-mappings",
        "music",
        "wanted",
        "activity",
        "activity-detail",
        "media-history",
      ].map((key) => qc.invalidateQueries({ queryKey: [key] }, { throwOnError: true }))
    );
    const fresh = await detail.refetch();
    return fresh.isSuccess && !fresh.isError && results.every((r) => r.status === "fulfilled");
  }
  async function apply() {
    if (!allowed || !preview || !confirmed || !session.data || !begin()) return;
    const base = preview,
      ids = [...selected],
      actor = session.data.user.id,
      started = generation.current;
    clearReview();
    setNotice(null);
    let message: string;
    try {
      const auth = await session.refetch();
      if (
        !auth.isSuccess ||
        auth.isError ||
        auth.data?.user.id !== actor ||
        auth.data?.user.role !== "admin"
      )
        throw new Error(tr("musicFileAssignments.accessChanged"));
      const fresh = await readPreview(ids);
      const payload = currentMusicAssignmentPayload(base, fresh, ids);
      if (
        !alive.current ||
        started !== generation.current ||
        latest.current.actor !== actor ||
        latest.current.role !== "admin" ||
        !latest.current.inventoryAllowed
      )
        throw new Error(tr("musicFileAssignments.accessChanged"));
      parseMusicAssignmentAck(
        await api<unknown>(path, { method: "POST", body: JSON.stringify(payload) }),
        base,
        ids
      );
      message = ids.length
        ? t("residual.file_assignments_updated_media_bytes_unchanged_f0fa48")
        : t("residual.file_detached_the_recorded_file_remains_available_in_7bfe0e");
    } catch (error) {
      message = musicAssignmentFailure(error instanceof ApiRequestError ? error.status : undefined);
    }
    const refreshed = await refresh().catch(() => false);
    if (alive.current) {
      setRefreshBlocked(!refreshed);
      setNotice(refreshed ? message : t("residual.value0_refresh_failed_reload_before_editing_again_bc1736", { value0: message }));
    }
    end();
  }
  async function reload() {
    if (!begin()) return;
    clearReview();
    setNotice(null);
    try {
      const auth = await session.refetch();
      const ok = await refresh();
      if (alive.current) {
        setRefreshBlocked(!ok || !auth.isSuccess || auth.isError);
        if (!ok) setNotice(t("residual.refresh_failed_reload_before_editing_again_8e5d0e"));
      }
    } finally {
      end();
    }
  }
  return (
    <section className="mt-3 border-t border-rule pt-3 text-sm" aria-label={tr("musicFileAssignments.fileAssignmentReview")}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="min-w-0 break-all font-semibold">{view?.fileName ?? tr("musicFileAssignments.fileAssignments")}</h3>
        <Button
          variant="ghost"
          title={tr("musicFileAssignments.reloadAssignments")}
          aria-label={tr("musicFileAssignments.reloadAssignments")}
          disabled={busy || detail.isFetching || targets.isFetching}
          onClick={() => void reload()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>
      {detail.isPending && <p role="status">{tr("musicFileAssignments.loadingAssignments")}</p>}
      {detail.isError && <p role="alert">{tr("musicFileAssignments.assignmentsCouldNotBeLoaded")}</p>}
      {view && !detail.isError && (
        <>
          <h4 className="mt-3 font-medium">{tr("musicFileAssignments.currentAssignments")}</h4>
          <ul
            aria-label={tr("musicFileAssignments.currentAssignments")}
            tabIndex={0}
            className="max-h-40 overflow-y-auto py-2 text-ink-2"
          >
            {view.currentTargetIds.length ? (
              view.currentTargetIds.map((id) => (
                <li key={id} className="break-words">
                  {view.targets.find((t) => t.id === id)
                    ? musicTrackLabel(view.targets.find((t) => t.id === id)!)
                    : tr("musicFileAssignments.trackEvidenceTruncated")}
                </li>
              ))
            ) : (
              <li>{tr("musicFileAssignments.detached2")}</li>
            )}
          </ul>
          {!allowed && (
            <p className="my-2 text-ink-2">
              {view.missing
                ? tr("musicFileAssignments.missingFileAssignmentChangesAre")
                : (view.blockedReason ??
                  view.access.reason ??
                  targets.data?.access.reason ??
                  tr("musicFileAssignments.readOnlyAccessReloadTo"))}
            </p>
          )}
          <h4 className="mt-3 font-medium">{tr("musicFileAssignments.availableTracks")}</h4>
          {targets.isPending && <p role="status">{tr("musicFileAssignments.loadingTracks")}</p>}
          {targets.isError && <p role="alert">{tr("musicFileAssignments.tracksCouldNotBeLoaded")}</p>}
          {targets.data && !targets.isError && (
            <>
              <div
                role="region"
                aria-label={tr("musicFileAssignments.availableTracks")}
                tabIndex={0}
                className="max-h-64 overflow-y-auto py-2"
              >
                {!targets.data.targets.length && <p>{tr("musicFileAssignments.noTracks")}</p>}
                {targets.data.targets.map((t) => (
                  <label key={t.id} className="flex items-start gap-2 py-1.5">
                    <input
                      type="checkbox"
                      className="mt-1 shrink-0"
                      checked={selected.includes(t.id)}
                      disabled={
                        !allowed ||
                        busy ||
                        targets.isFetching ||
                        !t.available ||
                        (!selected.includes(t.id) && selected.length >= 500)
                      }
                      onChange={(event) => {
                        clearReview();
                        setNotice(null);
                        setSelected((old) =>
                          event.target.checked
                            ? musicSelection([...old, t.id])
                            : old.filter((id) => id !== t.id)
                        );
                      }}
                    />
                    <span className="min-w-0 break-words">
                      {musicTrackLabel(t)}
                      {!t.available && <span className="text-ink-2">{tr("musicFileAssignments.unavailable")}</span>}
                    </span>
                  </label>
                ))}
              </div>
              <Pager
                label={tr("musicFileAssignments.trackPage")}
                page={page}
                total={targets.data.totalTargets}
                more={targets.data.hasMore}
                busy={busy || targets.isFetching}
                change={(next) => {
                  clearReview();
                  setPage(next);
                }}
              />
            </>
          )}
          <h4 className="mt-3 font-medium">{tr("musicFileAssignments.selectedTracks500", { length: selected.length })}</h4>
          <ul
            aria-label={tr("musicFileAssignments.selectedTracks")}
            tabIndex={0}
            className="max-h-40 overflow-y-auto py-2 text-ink-2"
          >
            {selected.length ? (
              selected.map((id) => (
                <li key={id} className="break-words">
                  {labels[id] ? musicTrackLabel(labels[id]) : tr("musicFileAssignments.trackLabelUnavailable")}
                </li>
              ))
            ) : (
              <li>{tr("musicFileAssignments.detachFileFromAllTracks")}</li>
            )}
          </ul>
          <div className="my-3 flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={!allowed || busy || !selected.length}
              onClick={() => {
                clearReview();
                setSelected([]);
              }}
            >{tr("musicFileAssignments.detach")}</Button>
            <Button
              className="inline-flex items-center gap-2"
              disabled={
                !allowed ||
                busy ||
                targets.isFetching ||
                sameMusicSelection(view.currentTargetIds, selected)
              }
              onClick={() => void reviewSelection()}
            >
              <UiIcon name="fact_check" />{tr("musicFileAssignments.reviewSelection")}</Button>
          </div>
          {preview && (
            <div className="border-t border-rule py-3">
              <p className="mb-2">
                {selected.length
                  ? tr("musicFileAssignments.assignThisFileToSelected", { length: selected.length })
                  : tr("musicFileAssignments.detachThisFileKeepIts")}
              </p>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy || !allowed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                <span>{tr("musicFileAssignments.confirmReviewedAssignmentChanges")}</span>
              </label>
              <Button
                className="mt-3 inline-flex items-center gap-2"
                disabled={busy || !allowed || !confirmed}
                onClick={() => void apply()}
              >
                <UiIcon name="save" />{tr("musicFileAssignments.applyAssignments")}</Button>
            </div>
          )}
        </>
      )}
      {busy && (
        <p role="status" className="mt-2">{tr("musicFileAssignments.checkingAssignments")}</p>
      )}
      {notice && (
        <p role="status" className="mt-3 break-words text-ink-2">
          {notice}
        </p>
      )}
    </section>
  );
}
