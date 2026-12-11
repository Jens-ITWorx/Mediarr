import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import {
  musicRepresentationReadinessPath,
  musicRepresentationJobStatus,
  musicRepresentationReason,
  musicRepresentationStatus,
  musicRepresentationTarget,
  musicRepresentationPolicySource,
  parseMusicRepresentationReadiness,
} from "../lib/music-representation-readiness.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { UiIcon } from "./UiIcon.js";
import { Button, StateChip } from "./ui/index.js";
import { MusicRenditionSetup } from "./MusicRenditionSetup.js";
import { MusicRenditionFiles } from "./MusicRenditionFiles.js";
import { MusicPreparationUndo } from "./MusicPreparationUndo.js";
import { MusicRenditionAcquisition } from "./MusicRenditionAcquisition.js";
import { MusicRenditionDesired } from "./MusicRenditionDesired.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();
type SelectedView =
  | { kind: "files"; id: string; label: string }
  | {
      kind: "acquisition" | "desired";
      id: string;
      label: string;
      editionId: string;
      readinessRevision: string;
      rootLabel: string;
    };

export function MusicRepresentationReadiness({
  albumId,
  albumTitle,
}: {
  albumId: string;
  albumTitle: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        className="flex w-11 shrink-0 items-center justify-center px-0"
        title={t("musicRepresentationReadiness.representations")}
        aria-label={t("musicRepresentationReadiness.representationsFor", { albumTitle })}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <UiIcon name="layers" />
      </Button>
      {open && (
        <ReadinessDialog
          key={albumId}
          albumId={albumId}
          albumTitle={albumTitle}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ReadinessDialog({
  albumId,
  albumTitle,
  onClose,
}: {
  albumId: string;
  albumTitle: string;
  onClose: () => void;
}) {
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const session = useSession();
  const [selected, setSelected] = useState<SelectedView | null>(null);
  const [undoPendingCount, setUndoPendingCount] = useState(0);
  const [acquisitionPendingCount, setAcquisitionPendingCount] = useState(0);
  const undoPending = undoPendingCount > 0;
  const acquisitionPostPending = acquisitionPendingCount > 0;
  const commandPending = undoPending || acquisitionPostPending;
  const restoreFocus = useRef<{ kind: "files" | "acquisition" | "desired"; id: string } | null>(
    null
  );
  const inspectorButtons = useRef(new Map<string, HTMLButtonElement>());
  const acquisitionButtons = useRef(new Map<string, HTMLButtonElement>());
  const desiredButtons = useRef(new Map<string, HTMLButtonElement>());
  const query = useQuery({
    enabled: selected === null,
    queryKey: ["music-representation-readiness", albumId],
    queryFn: async ({ signal }) =>
      parseMusicRepresentationReadiness(
        await api<unknown>(musicRepresentationReadinessPath(albumId), { signal }),
        albumId
      ),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: (query) =>
      query.state.status === "success" &&
      query.state.data?.slots.some(
        (slot) =>
          slot.latestJob && ["queued", "running", "cancelling"].includes(slot.latestJob.status)
      )
        ? 5000
        : false,
  });
  // Cached values cannot describe current readiness during a refresh or after a failed read.
  const current = online && query.isSuccess && query.fetchStatus === "idle" ? query.data : null;
  const paused = !online || query.fetchStatus === "paused";
  const unknown = paused || (query.isError && !query.isFetching);
  useEffect(() => {
    if (!selected && current && restoreFocus.current) {
      const restore = restoreFocus.current;
      (restore.kind === "files"
        ? inspectorButtons
        : restore.kind === "desired"
          ? desiredButtons
          : acquisitionButtons
      ).current
        .get(restore.id)
        ?.focus();
      restoreFocus.current = null;
    }
  }, [selected, current]);
  const failure =
    query.error instanceof ApiRequestError
      ? query.error.status === 401
        ? t("musicRepresentationReadiness.yourSessionExpired")
        : query.error.status === 403
          ? t("musicRepresentationReadiness.representationReadinessIsUnavailableFor")
          : t("musicRepresentationReadiness.representationReadinessIsCurrentlyUnavai")
      : t("musicRepresentationReadiness.representationReadinessCouldNotBe");
  return (
    <WorkspaceDialog
      nestedFooter
      open
      onClose={() => {
        if (!commandPending) onClose();
      }}
      title={t("musicRepresentationReadiness.representations")}
      closeDisabled={commandPending}
      width="3xl"
    >
      {selected ? (
        selected.kind === "files" ? (
          <MusicRenditionFiles
            key={`files:${selected.id}`}
            albumId={albumId}
            representationId={selected.id}
            slotLabel={selected.label}
            onBack={() => setSelected(null)}
            onPostPending={(pending) =>
              setAcquisitionPendingCount((count) => Math.max(0, count + (pending ? 1 : -1)))
            }
          />
        ) : selected.kind === "desired" ? (
          <MusicRenditionDesired
            key={`desired:${selected.id}:${selected.editionId}`}
            albumId={albumId}
            albumTitle={albumTitle}
            editionId={selected.editionId}
            representationId={selected.id}
            slotKey={selected.label}
            parentCurrent={Boolean(
              current?.status === "prepared" &&
              current.editionId === selected.editionId &&
              current.slots.some(
                (slot) =>
                  slot.id === selected.id &&
                  slot.status === "prepared" &&
                  slot.key === selected.label
              )
            )}
            onBack={() => setSelected(null)}
            onPostPending={(pending) =>
              setAcquisitionPendingCount((count) => Math.max(0, count + (pending ? 1 : -1)))
            }
            onChanged={() => query.refetch()}
          />
        ) : (
          <MusicRenditionAcquisition
            key={`acquisition:${selected.id}:${selected.editionId}`}
            albumId={albumId}
            albumTitle={albumTitle}
            editionId={selected.editionId}
            representationId={selected.id}
            slotKey={selected.label}
            rootLabel={selected.rootLabel}
            readinessRevision={current?.revision ?? selected.readinessRevision}
            parentCurrent={Boolean(
              current?.status === "prepared" &&
              current.editionId === selected.editionId &&
              current.slots.some(
                (slot) =>
                  slot.id === selected.id &&
                  slot.status === "prepared" &&
                  slot.key === selected.label &&
                  slot.root?.label === selected.rootLabel &&
                  slot.target !== null &&
                  slot.quality !== undefined
              )
            )}
            onBack={() => setSelected(null)}
            onPostPending={(pending) =>
              setAcquisitionPendingCount((count) => Math.max(0, count + (pending ? 1 : -1)))
            }
            onQueued={() => query.refetch()}
          />
        )
      ) : (
        <div className="min-w-0 text-left text-meta text-ink-2">
          <div className="mb-3 flex min-w-0 items-start justify-between gap-3 border-b border-rule pb-3">
            <h3 className="min-w-0 break-words text-body font-medium text-ink [overflow-wrap:anywhere]">
              {albumTitle}
            </h3>
            <Button
              variant="ghost"
              className="flex w-11 shrink-0 items-center justify-center px-0"
              aria-label={query.isError ? t("musicRepresentationReadiness.retryRepresentations") : t("musicRepresentationReadiness.refreshRepresentations")}
              title={query.isError ? t("musicRepresentationReadiness.retryRepresentations") : t("musicRepresentationReadiness.refreshRepresentations")}
              disabled={query.isFetching || commandPending}
              onClick={() => void query.refetch()}
            >
              <UiIcon name="refresh" />
            </Button>
          </div>
          <div role="status" aria-live="polite" aria-busy={query.isFetching}>
            {unknown ? (
              <div className="border-l-2 border-danger py-2 pl-3">
                <p className="font-medium text-ink">{t("musicRepresentationReadiness.readinessUnknown")}</p>
                <p className="mt-1">{paused ? t("musicRepresentationReadiness.networkConnectionUnavailable") : failure}</p>
                {query.data && <p className="mt-1">{t("musicRepresentationReadiness.previousValuesAreOutOf")}</p>}
              </div>
            ) : query.isFetching || query.isPending ? (
              <p className="py-3">{t("musicRepresentationReadiness.checkingReadiness")}</p>
            ) : current ? (
              <div className="flex flex-wrap items-start gap-x-3 gap-y-2 pb-3">
                <StateChip tone={current.status === "needs_review" ? "warning" : "neutral"}>
                  {musicRepresentationStatus(current.status)}
                </StateChip>
                <p className="min-w-0 flex-1 basis-48 break-words">
                  {musicRepresentationReason(current.reason)}
                </p>
              </div>
            ) : null}
          </div>
          {current && (
            <>
              {current.slots.length === 0 ? (
                <div className="border-t border-rule py-4">
                  <p>
                    {current.status === "unconfigured"
                      ? t("musicRepresentationReadiness.noRepresentationsConfigured")
                      : t("musicRepresentationReadiness.noVerifiedRepresentations")}
                  </p>
                  {current.status === "unconfigured" && (
                    <MusicRenditionSetup albumId={albumId} onPrepared={() => query.refetch()} />
                  )}
                </div>
              ) : (
                <table className="w-full table-fixed border-collapse text-left text-meta">
                  <caption className="sr-only">{t("musicRepresentationReadiness.preparedRepresentationConfigurationFor", { albumTitle })}
                  </caption>
                  <thead className="text-meta text-ink-3">
                    <tr className="border-y border-rule">
                      <th className="w-[46%] py-2 pr-3 font-medium">{t("musicRepresentationReadiness.representation")}</th>
                      <th className="py-2 font-medium">{t("musicRepresentationReadiness.readiness")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {current.slots.map((slot) => (
                      <tr key={slot.id} className="border-b border-rule align-top">
                        <td className="py-3 pr-3 [overflow-wrap:anywhere]">
                          <p className="mb-2 font-medium text-ink">
                            {slot.key ?? t("musicRepresentationReadiness.unknown")}
                          </p>
                          <Button
                            variant="ghost"
                            className="mb-2 flex w-11 items-center justify-center px-0"
                            title={t("musicRepresentationReadiness.inspectRegisteredTracks")}
                            aria-label={t("musicRepresentationReadiness.inspectRegisteredTracksFor", { key: slot.key ?? t("residual.unknown_representation_6bb55a") })}
                            ref={(button) => {
                              if (button) inspectorButtons.current.set(slot.id, button);
                              else inspectorButtons.current.delete(slot.id);
                            }}
                            disabled={commandPending}
                            onClick={() => {
                              restoreFocus.current = { kind: "files", id: slot.id };
                              setSelected({
                                kind: "files",
                                id: slot.id,
                                label: slot.key ?? t("musicRepresentationReadiness.unknownRepresentation"),
                              });
                            }}
                          >
                            <UiIcon name="list_alt" />
                          </Button>
                          {session.isSuccess &&
                            !session.isError &&
                            session.data?.user.role === "admin" &&
                            current.status === "prepared" &&
                            current.editionId !== null &&
                            slot.status === "prepared" &&
                            slot.key !== null &&
                            slot.root !== null &&
                            slot.target !== null &&
                            slot.quality !== undefined && (
                              <Button
                                variant="secondary"
                                className="mb-2 w-full justify-start"
                                disabled={commandPending}
                                ref={(button) => {
                                  if (button) acquisitionButtons.current.set(slot.id, button);
                                  else acquisitionButtons.current.delete(slot.id);
                                }}
                                onClick={() => {
                                  if (
                                    !slot.key ||
                                    !slot.root ||
                                    !current.editionId ||
                                    !session.isSuccess ||
                                    session.isError ||
                                    session.data?.user.role !== "admin"
                                  )
                                    return;
                                  restoreFocus.current = { kind: "acquisition", id: slot.id };
                                  setSelected({
                                    kind: "acquisition",
                                    id: slot.id,
                                    label: slot.key,
                                    editionId: current.editionId!,
                                    readinessRevision: current.revision,
                                    rootLabel: slot.root.label,
                                  });
                                }}
                              >
                                <UiIcon name="search" />{t("musicRepresentationReadiness.reviewAcquisition")}</Button>
                            )}
                          {session.isSuccess &&
                            !session.isError &&
                            session.data?.user.role === "admin" &&
                            current.status === "prepared" &&
                            current.editionId !== null &&
                            slot.status === "prepared" &&
                            slot.key !== null &&
                            slot.root !== null && (
                              <Button
                                variant="ghost"
                                className="mb-2 w-full justify-start"
                                disabled={commandPending}
                                ref={(button) => {
                                  if (button) desiredButtons.current.set(slot.id, button);
                                  else desiredButtons.current.delete(slot.id);
                                }}
                                onClick={() => {
                                  if (!slot.key || !slot.root || !current.editionId) return;
                                  restoreFocus.current = { kind: "desired", id: slot.id };
                                  setSelected({
                                    kind: "desired",
                                    id: slot.id,
                                    label: slot.key,
                                    editionId: current.editionId,
                                    readinessRevision: current.revision,
                                    rootLabel: slot.root.label,
                                  });
                                }}
                              >
                                <UiIcon name="tune" />{t("musicRepresentationReadiness.desiredSettings")}</Button>
                            )}
                          <dl className="space-y-1">
                            <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.target")}</dt>
                            <dd>{musicRepresentationTarget(slot.target)}</dd>
                            <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.profile")}</dt>
                            <dd>{slot.profile?.name ?? t("musicRepresentationReadiness.unknown")}</dd>
                            <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.root")}</dt>
                            <dd>{slot.root?.label ?? t("musicRepresentationReadiness.unknown")}</dd>
                          </dl>
                        </td>
                        <td className="py-3 [overflow-wrap:anywhere]">
                          <StateChip tone={slot.status === "needs_review" ? "warning" : "neutral"}>
                            {musicRepresentationStatus(slot.status)}
                          </StateChip>
                          <p className="mt-2">{musicRepresentationReason(slot.reason)}</p>
                          {slot.quality ? (
                            <dl className="mt-2 space-y-1" aria-label={t("musicRepresentationReadiness.effectiveMusicPolicy")}>
                              <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.completeness")}</dt>
                              <dd>
                                {slot.quality.requireComplete.value
                                  ? t("musicRepresentationReadiness.completeAlbum")
                                  : t("musicRepresentationReadiness.partialAllowed")}{" "}
                                (
                                {musicRepresentationPolicySource(
                                  slot.quality.requireComplete.source
                                )}
                                )
                              </dd>
                              <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.minimumQuality")}</dt>
                              <dd>
                                {slot.quality.minFormatTier.value === "lossless"
                                  ? t("musicRepresentationReadiness.lossless")
                                  : t("musicRepresentationReadiness.lossy")}{" "}
                                (
                                {musicRepresentationPolicySource(slot.quality.minFormatTier.source)}
                                )
                              </dd>
                              {slot.quality.renditionTarget && (
                                <>
                                  <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.policyAudioTarget")}</dt>
                                  <dd>
                                    {musicRepresentationTarget(slot.quality.renditionTarget.value)}{" "}
                                    (
                                    {musicRepresentationPolicySource(
                                      slot.quality.renditionTarget.source
                                    )}
                                    )
                                  </dd>
                                </>
                              )}
                            </dl>
                          ) : (
                            <p className="mt-2 text-ink-3">{t("musicRepresentationReadiness.effectivePolicyUnavailable")}</p>
                          )}
                          {slot.tracks && (
                            <dl className="mt-2 space-y-1">
                              <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.registeredTracks")}</dt>
                              <dd>
                                {slot.tracks.registered} / {slot.tracks.total}
                              </dd>
                              <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.unmappedTracks")}</dt>
                              <dd>{slot.tracks.unmapped}</dd>
                              {slot.tracks.registeredMissing > 0 && (
                                <>
                                  <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.registeredMissing")}</dt>
                                  <dd>{slot.tracks.registeredMissing}</dd>
                                </>
                              )}
                            </dl>
                          )}
                          {slot.latestJob && (
                            <dl className="mt-2 space-y-1">
                              <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.latestJob")}</dt>
                              <dd>{musicRepresentationJobStatus(slot.latestJob)}</dd>
                              {slot.latestJob.fulfilledTracks !== null && (
                                <>
                                  <dt className="text-meta text-ink-3">{t("musicRepresentationReadiness.tracksFulfilled")}</dt>
                                  <dd>{slot.latestJob.fulfilledTracks}</dd>
                                </>
                              )}
                            </dl>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
          {/* Cached presence preserves an in-flight review, never its authority. */}
          {(query.data?.slots.length ?? 0) > 0 && (
            <MusicPreparationUndo
              albumId={albumId}
              readinessKnown={current !== null}
              onUndone={() => query.refetch()}
              onBusy={(pending) =>
                setUndoPendingCount((count) => Math.max(0, count + (pending ? 1 : -1)))
              }
            />
          )}
        </div>
      )}
    </WorkspaceDialog>
  );
}
