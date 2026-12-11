import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  musicRenditionAcquisitionAcquirePath,
  musicRenditionAcquisitionConfirmBody,
  musicRenditionAcquisitionPublicReason,
  musicRenditionAcquisitionReviewMatches,
  musicRenditionAcquisitionReviewPath,
  musicRenditionAcquisitionRootLabel,
  musicRenditionAcquisitionTicketIsCurrent,
  parseMusicRenditionAcquisitionAck,
  parseMusicRenditionAcquisitionReview,
  type MusicRenditionAcquisitionSubmission,
} from "../lib/music-rendition-acquisition.js";
import {
  musicRepresentationPolicySource,
  musicRepresentationTarget,
} from "../lib/music-representation-readiness.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

export function MusicRenditionAcquisition({
  albumId,
  albumTitle,
  editionId,
  representationId,
  slotKey,
  rootLabel,
  readinessRevision,
  parentCurrent,
  onBack,
  onPostPending,
  onQueued,
}: {
  albumId: string;
  albumTitle: string;
  editionId: string;
  representationId: string;
  slotKey: string;
  rootLabel: string;
  readinessRevision: string;
  parentCurrent: boolean;
  onBack: () => void;
  onPostPending: (pending: boolean) => void;
  onQueued: () => Promise<unknown>;
}) {
  const session = useSession();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const confirmedRef = useRef<string | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const [postPending, setPostPending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const pending = useRef(false);
  const submitted = useRef<MusicRenditionAcquisitionSubmission | null>(null);
  const postOwner = useRef<MusicRenditionAcquisitionSubmission | null>(null);
  const live = useRef({
    scope: "",
    generation: 0,
    connectivity: 0,
    alive: true,
    actorUserId: null as string | null,
    actorRole: null as string | null,
    sessionError: false,
    parentCurrent: false,
    parentRevision: readinessRevision,
  });
  const actorUserId = session.data?.user.id ?? null;
  const actorRole = session.data?.user.role ?? null;
  const scope = JSON.stringify([
    albumId,
    albumTitle,
    editionId,
    representationId,
    slotKey,
    rootLabel,
    readinessRevision,
    actorUserId,
    actorRole,
    session.isError,
  ]);
  if (live.current.scope !== scope) {
    live.current.scope = scope;
    live.current.generation++;
    confirmedRef.current = null;
  }
  if (live.current.parentCurrent !== parentCurrent) {
    live.current.parentCurrent = parentCurrent;
    live.current.generation++;
    confirmedRef.current = null;
  }
  live.current.actorUserId = actorUserId;
  live.current.actorRole = actorRole;
  live.current.sessionError = session.isError;
  live.current.parentRevision = readinessRevision;

  useEffect(() => {
    live.current.alive = true;
    const unsubscribe = onlineManager.subscribe(() => {
      live.current.connectivity++;
      confirmedRef.current = null;
      setConfirmedKey(null);
    });
    return () => {
      live.current.alive = false;
      live.current.generation++;
      live.current.connectivity++;
      unsubscribe();
    };
  }, []);

  const review = useQuery({
    queryKey: [
      "music-rendition-acquisition-review",
      albumId,
      editionId,
      representationId,
      actorUserId,
      readinessRevision,
      live.current.generation,
      live.current.connectivity,
    ],
    enabled: Boolean(
      online && parentCurrent && session.isSuccess && !session.isError && actorUserId
    ),
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!actorUserId) throw new Error(t("musicRenditionAcquisition.acquisitionReviewCouldNotBe"));
      return parseMusicRenditionAcquisitionReview(
        await api<unknown>(
          musicRenditionAcquisitionReviewPath(albumId, representationId, editionId),
          { signal }
        ),
        { albumId, editionId, representationId, actorUserId }
      );
    },
  });
  const currentReview =
    online &&
    parentCurrent &&
    session.isSuccess &&
    !session.isError &&
    actorUserId &&
    review.isSuccess &&
    review.fetchStatus === "idle" &&
    review.data.actorUserId === actorUserId
      ? review.data
      : null;
  const confirmationKey = currentReview
    ? JSON.stringify([
        live.current.scope,
        live.current.generation,
        live.current.connectivity,
        currentReview.actorUserId,
        currentReview.target.albumIdentityId,
        currentReview.target.editionId,
        currentReview.target.representationId,
        currentReview.bindingRevision,
        currentReview.reviewToken,
      ])
    : null;

  const acquisition = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: MusicRenditionAcquisitionSubmission) => {
      let sent = false;
      const isCurrent = () =>
        musicRenditionAcquisitionTicketIsCurrent(
          ticket,
          live.current,
          onlineManager.isOnline(),
          confirmedRef.current
        );
      try {
        if (pending.current !== true || submitted.current !== ticket || !isCurrent())
          throw new Error(t("musicRenditionAcquisition.reviewIsNoLongerCurrent"));
        const [freshActor, freshReview, mode, observe] = await Promise.all([
          session.refetch(),
          review.refetch(),
          api<{ semantics?: { mode?: unknown } }>("/operations/mode"),
          api<{ observe?: unknown }>("/operations/observe"),
        ]);
        if (
          !isCurrent() ||
          !freshActor.isSuccess ||
          freshActor.isError ||
          freshActor.data?.user.id !== ticket.actorId ||
          freshActor.data.user.role !== "admin" ||
          !freshReview.isSuccess ||
          freshReview.isError ||
          !freshReview.data ||
          !musicRenditionAcquisitionReviewMatches(freshReview.data, ticket.review) ||
          !freshReview.data.access.canAcquire ||
          mode?.semantics?.mode !== "normal" ||
          observe?.observe !== false
        )
          throw new Error(t("musicRenditionAcquisition.currentAdministratorReviewRequired"));
        if (!isCurrent()) throw new Error(t("musicRenditionAcquisition.reviewIsNoLongerCurrent"));

        postOwner.current = ticket;
        setPostPending(true);
        onPostPending(true);
        sent = true;
        const raw = await api<unknown>(
          musicRenditionAcquisitionAcquirePath(albumId, representationId),
          {
            method: "POST",
            body: JSON.stringify(musicRenditionAcquisitionConfirmBody(ticket.review)),
          }
        );
        const ack = parseMusicRenditionAcquisitionAck(raw, ticket.review.target);
        if (isCurrent()) {
          setNotice(
            ack.disposition === "queued"
              ? t("residual.acquisition_queued_for_this_slot_a1f2d6")
              : t("residual.acquisition_was_already_queued_for_this_slot_373d0e")
          );
          confirmedRef.current = null;
          setConfirmedKey(null);
          void onQueued().catch(() => undefined);
        }
        return ack;
      } catch {
        if (isCurrent()) {
          setNotice(
            sent
              ? t("residual.the_acquisition_acknowledgement_could_not_be_verifie_617ba7")
              : t("residual.administrator_access_runtime_mode_or_the_reviewed_sl_a4ae08")
          );
          confirmedRef.current = null;
          setConfirmedKey(null);
          if (sent) setUncertain(true);
        }
        return null;
      } finally {
        if (postOwner.current === ticket) {
          postOwner.current = null;
          if (live.current.alive) setPostPending(false);
          onPostPending(false);
        }
        if (submitted.current === ticket) {
          submitted.current = null;
          pending.current = false;
          if (live.current.alive) setInFlight(false);
        }
      }
    },
  });

  const beginAcquisition = () => {
    if (
      pending.current ||
      !currentReview ||
      !currentReview.access.canAcquire ||
      !session.isSuccess ||
      session.isError ||
      session.data?.user.role !== "admin" ||
      !confirmationKey ||
      confirmedRef.current !== confirmationKey ||
      uncertain ||
      !parentCurrent ||
      !onlineManager.isOnline()
    )
      return;
    pending.current = true;
    const savedReview = freezeSnapshot(structuredClone(currentReview));
    const ticket: MusicRenditionAcquisitionSubmission = Object.freeze({
      review: savedReview,
      actorId: session.data.user.id,
      scope: live.current.scope,
      generation: live.current.generation,
      connectivity: live.current.connectivity,
      parentRevision: readinessRevision,
      confirmationKey,
    });
    submitted.current = ticket;
    setInFlight(true);
    setNotice(null);
    acquisition.mutate(ticket);
  };

  const backToRepresentations = () => {
    if (postOwner.current) return;
    live.current.generation++;
    confirmedRef.current = null;
    setConfirmedKey(null);
    onBack();
  };

  const refreshReview = async () => {
    if (inFlight || postPending || !online) return;
    confirmedRef.current = null;
    setConfirmedKey(null);
    setNotice(null);
    const generation = live.current.generation;
    const refreshed = await review.refetch();
    if (
      live.current.alive &&
      live.current.generation === generation &&
      onlineManager.isOnline() &&
      refreshed.isSuccess &&
      !refreshed.isError &&
      refreshed.data?.actorUserId === live.current.actorUserId
    )
      setUncertain(false);
  };

  const loading = review.isPending || review.isFetching;
  const paused = !online || review.fetchStatus === "paused";
  return (
    <div className="min-w-0 text-left text-meta text-ink-2">
      <div className="mb-3 flex min-w-0 items-start justify-between gap-3 border-b border-rule pb-3">
        <div className="min-w-0">
          <h3 className="break-words text-body font-medium text-ink [overflow-wrap:anywhere]">{t("musicRenditionAcquisition.acquisitionReview")}</h3>
          <p className="mt-1 break-words [overflow-wrap:anywhere]">{albumTitle}</p>
        </div>
        <Button
          variant="ghost"
          className="flex w-11 shrink-0 items-center justify-center px-0"
          aria-label={t("musicRenditionAcquisition.refreshAcquisitionReview")}
          title={t("musicRenditionAcquisition.refreshAcquisitionReview")}
          disabled={loading || inFlight || postPending || !online}
          onClick={() => void refreshReview()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>

      <div aria-busy={loading}>
        {paused ? (
          <p className="break-words border-l-2 border-danger py-2 pl-3" role="status">{t("musicRenditionAcquisition.networkConnectionUnavailable")}</p>
        ) : !parentCurrent ? (
          <p
            className="break-words border-l-2 border-warning py-2 pl-3 [overflow-wrap:anywhere]"
            role="status"
          >{t("musicRenditionAcquisition.thisPreparedSlotIsNo")}</p>
        ) : loading ? (
          <p className="py-3" role="status">{t("musicRenditionAcquisition.checkingAcquisitionReview")}</p>
        ) : review.isError ? (
          <p className="break-words border-l-2 border-danger py-2 pl-3" role="status">{t("musicRenditionAcquisition.acquisitionReviewCouldNotBe2")}</p>
        ) : currentReview ? (
          <>
            <dl className="grid min-w-0 grid-cols-[minmax(7rem,0.8fr)_minmax(0,1.5fr)] gap-x-3 gap-y-2 border-b border-rule pb-3 [overflow-wrap:anywhere]">
              <dt className="text-ink-3">{t("musicRenditionAcquisition.representationSlot")}</dt>
              <dd className="text-ink">{currentReview.slotKey}</dd>
              <dt className="text-ink-3">{t("musicRenditionAcquisition.registeredRoot")}</dt>
              <dd>{musicRenditionAcquisitionRootLabel(currentReview.root.label)}</dd>
              <dt className="text-ink-3">{t("musicRenditionAcquisition.audioGoal")}</dt>
              <dd>{musicRepresentationTarget(currentReview.audioGoal)}</dd>
              <dt className="text-ink-3">{t("musicRenditionAcquisition.tracks")}</dt>
              <dd>
                {t("musicRenditionAcquisition.registeredUnmapped", { registered: currentReview.tracks.registered, unmapped: currentReview.tracks.unmapped, value: currentReview.tracks.registeredMissing > 0
                  ? t("residual.value0_marked_missing_1b2045", { value0: currentReview.tracks.registeredMissing })
                  : "" })}
              </dd>
            </dl>
            <dl
              className="mt-3 grid min-w-0 grid-cols-[minmax(7rem,0.8fr)_minmax(0,1.5fr)] gap-x-3 gap-y-2 [overflow-wrap:anywhere]"
              aria-label={t("musicRenditionAcquisition.effectiveMusicPolicyAndProvenance")}
            >
              <dt className="text-ink-3">{t("musicRenditionAcquisition.completeness")}</dt>
              <dd>
                {currentReview.quality.requireComplete.value ? t("musicRenditionAcquisition.completeAlbum") : t("musicRenditionAcquisition.partialAllowed")}{" "}
                ({musicRepresentationPolicySource(currentReview.quality.requireComplete.source)})
              </dd>
              <dt className="text-ink-3">{t("musicRenditionAcquisition.minimumQuality")}</dt>
              <dd>
                {currentReview.quality.minFormatTier.value === "lossless" ? t("musicRenditionAcquisition.lossless") : t("musicRenditionAcquisition.lossy")} (
                {musicRepresentationPolicySource(currentReview.quality.minFormatTier.source)})
              </dd>
              {currentReview.quality.renditionTarget && (
                <>
                  <dt className="text-ink-3">{t("musicRenditionAcquisition.policyAudioTarget")}</dt>
                  <dd>
                    {musicRepresentationTarget(currentReview.quality.renditionTarget.value)} (
                    {musicRepresentationPolicySource(currentReview.quality.renditionTarget.source)})
                  </dd>
                </>
              )}
            </dl>

            {!currentReview.access.canAcquire ? (
              <p
                className="mt-3 break-words border-l-2 border-warning py-2 pl-3 [overflow-wrap:anywhere]"
                role="status"
              >
                {musicRenditionAcquisitionPublicReason(currentReview.access.reason)}
              </p>
            ) : (
              <div className="mt-4 border-t border-rule pt-3">
                <label className="flex min-w-0 items-start gap-2 text-ink">
                  <input
                    className="mt-0.5 shrink-0"
                    type="checkbox"
                    checked={confirmedKey === confirmationKey}
                    disabled={inFlight || postPending || uncertain || !online || !parentCurrent}
                    onChange={(event) => {
                      const next = event.target.checked ? confirmationKey : null;
                      confirmedRef.current = next;
                      setConfirmedKey(next);
                    }}
                  />
                  <span className="min-w-0 break-words [overflow-wrap:anywhere]">{t("musicRenditionAcquisition.confirmAcquisitionForThisExact")}</span>
                </label>
                {session.data?.user.role !== "admin" && (
                  <p className="mt-2 text-ink-3" role="status">{t("musicRenditionAcquisition.administratorAccessIsRequiredTo")}</p>
                )}
                <Button
                  variant="secondary"
                  className="mt-3"
                  disabled={
                    session.data?.user.role !== "admin" ||
                    confirmedKey !== confirmationKey ||
                    inFlight ||
                    postPending ||
                    uncertain ||
                    !online ||
                    !parentCurrent
                  }
                  onClick={beginAcquisition}
                >
                  <UiIcon name="download" />
                  {inFlight ? t("musicRenditionAcquisition.confirmingAcquisition") : t("musicRenditionAcquisition.confirmAcquisition")}
                </Button>
              </div>
            )}
          </>
        ) : null}
      </div>

      {notice && (
        <p className="mt-3 break-words border-l-2 border-rule-strong py-2 pl-3" role="status">
          {notice}
        </p>
      )}
      {uncertain && (
        <p className="mt-2 break-words text-danger" role="alert">{t("musicRenditionAcquisition.theRequestMayHaveBeen")}</p>
      )}

      <div className="mt-4 flex flex-wrap gap-2 border-t border-rule pt-3">
        <Button variant="ghost" disabled={postPending} onClick={backToRepresentations}>
          <UiIcon name="arrow_back" />{t("musicRenditionAcquisition.backToRepresentations")}</Button>
      </div>
    </div>
  );
}
