import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import {
  musicPreparationUndoPreviewSchema,
  type MusicPreparationUndoPreview,
} from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { parseMusicRepresentationReadiness } from "../lib/music-representation-readiness.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
type Submission = Readonly<{
  saved: MusicPreparationUndoPreview;
  actorId: string;
  generation: number;
}>;
export function MusicPreparationUndo({
  albumId,
  readinessKnown,
  onUndone,
  onBusy,
}: {
  albumId: string;
  readinessKnown: boolean;
  onUndone: () => Promise<unknown>;
  onBusy: (busy: boolean) => void;
}) {
  const session = useSession();
  const online = useSyncExternalStore(
    subscribeOnline,
    () => onlineManager.isOnline(),
    () => true
  );
  const [open, setOpen] = useState(false);
  const [confirmedRevision, setConfirmedRevision] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const running = useRef(false);
  const submitted = useRef<Submission | null>(null);
  const alive = useRef(true),
    busy = useRef(false),
    epoch = useRef(0);
  const live = useRef(session);
  live.current = session;
  const readiness = useRef(readinessKnown);
  readiness.current = readinessKnown;
  const actorScope = `${albumId}:${session.data?.user.id ?? ""}:${session.data?.user.role ?? ""}:${session.isError}`;
  const scope = useRef(actorScope);
  if (scope.current !== actorScope) {
    scope.current = actorScope;
    epoch.current++;
  }
  useEffect(() => {
    alive.current = true;
    const unsubscribe = onlineManager.subscribe(() => {
      epoch.current++;
      setConfirmedRevision(null);
    });
    return () => {
      alive.current = false;
      epoch.current++;
      unsubscribe();
    };
  }, [albumId]);
  const path = `/music/albums/${albumId}/representations/setup/undo`;
  const review = useQuery({
    queryKey: ["music-preparation-undo", albumId, session.data?.user.id, session.data?.user.role],
    enabled: open && online && readinessKnown && session.data?.user.role === "admin",
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const result = musicPreparationUndoPreviewSchema.parse(await api<unknown>(path, { signal }));
      if (result.albumId !== albumId)
        throw new Error(t("musicPreparationUndo.preparationReviewDoesNotMatch"));
      return result;
    },
  });
  const current =
    readinessKnown &&
    online &&
    !session.isError &&
    review.isSuccess &&
    review.fetchStatus === "idle"
      ? review.data
      : null;
  const confirmationKey = current ? `${actorScope}:${epoch.current}:${current.revision}` : null;
  const undo = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: Submission) => {
      if (running.current || !busy.current || submitted.current !== ticket) return;
      running.current = true;
      let sent = false;
      try {
        if (
          !current?.access.canUndo ||
          uncertain ||
          confirmedRevision !== confirmationKey ||
          !session.data
        )
          throw new Error(t("musicPreparationUndo.preparationReviewChanged"));
        const { saved, actorId, generation } = ticket;
        const guard = () => {
          if (
            !alive.current ||
            !readiness.current ||
            epoch.current !== generation ||
            !onlineManager.isOnline() ||
            live.current.isError ||
            live.current.data?.user.id !== actorId ||
            live.current.data.user.role !== "admin"
          )
            throw new Error(t("musicPreparationUndo.accessOrConnectionChanged"));
        };
        const checkActor = async () => {
          guard();
          const actor = await session.refetch();
          guard();
          if (
            !actor.isSuccess ||
            actor.isError ||
            actor.data?.user.id !== actorId ||
            actor.data.user.role !== "admin"
          )
            throw new Error(t("musicPreparationUndo.accessChanged"));
        };
        await checkActor();
        const fresh = await review.refetch();
        guard();
        if (
          !fresh.isSuccess ||
          fresh.isError ||
          !fresh.data?.access.canUndo ||
          fresh.data.revision !== saved.revision ||
          JSON.stringify(fresh.data.slots) !== JSON.stringify(saved.slots)
        )
          throw new Error(t("musicPreparationUndo.preparationChanged"));
        await checkActor();
        guard();
        sent = true;
        const result = parseMusicRepresentationReadiness(
          await api<unknown>(path, {
            method: "POST",
            body: JSON.stringify({ expectedRevision: saved.revision }),
          }),
          albumId
        );
        if (result.status !== "unconfigured" || result.slots.length !== 0)
          throw new Error(t("musicPreparationUndo.undoAcknowledgementCouldNotBe"));
        if (
          alive.current &&
          live.current.data?.user.id === actorId &&
          live.current.data.user.role === "admin"
        ) {
          setNotice(t("residual.unused_preparation_undone_5080e5"));
          setConfirmedRevision(null);
        }
      } catch {
        if (alive.current) {
          setNotice(
            sent
              ? t("residual.undo_could_not_be_confirmed_refresh_representations__c32bc4")
              : t("residual.preparation_or_access_changed_review_again_before_un_28855e")
          );
          setConfirmedRevision(null);
          setUncertain(sent);
        }
      } finally {
        if (sent && alive.current && onlineManager.isOnline())
          await onUndone().catch(() => undefined);
        busy.current = false;
        running.current = false;
        submitted.current = null;
        setInFlight(false);
        onBusy(false);
      }
    },
  });
  const beginUndo = () => {
    if (
      busy.current ||
      !current?.access.canUndo ||
      uncertain ||
      confirmedRevision !== confirmationKey ||
      !session.data
    )
      return;
    busy.current = true;
    const ticket: Submission = {
      saved: {
        ...current,
        access: { ...current.access },
        slots: current.slots.map((slot) => ({ ...slot })),
      },
      actorId: session.data.user.id,
      generation: epoch.current,
    };
    submitted.current = ticket;
    setInFlight(true);
    onBusy(true);
    undo.mutate(ticket);
  };
  const cancelUndo = () => {
    epoch.current++;
    setOpen(false);
    setConfirmedRevision(null);
  };
  if (session.data?.user.role !== "admin") return null;
  if (!open)
    return (
      <Button
        variant="ghost"
        disabled={!readinessKnown || !online || session.isError}
        onClick={() => setOpen(true)}
      >
        <UiIcon name="undo" />{t("musicPreparationUndo.undoUnusedPreparation")}</Button>
    );
  return (
    <fieldset className="mt-3 min-w-0 border-t border-rule py-3">
      <legend className="text-ui font-medium text-ink">{t("musicPreparationUndo.undoUnusedPreparation")}</legend>
      {(review.isFetching || review.isPending) && online && (
        <p role="status">{t("musicPreparationUndo.checkingPreparation")}</p>
      )}
      {(!online || review.isError || session.isError) && (
        <p role="alert" className="text-danger">{t("musicPreparationUndo.preparationCouldNotBeVerified")}</p>
      )}
      {current && (
        <>
          <ul className="my-2 space-y-1">
            {current.slots.map((slot) => (
              <li key={slot.id} className="break-words">
                {slot.key}
              </li>
            ))}
          </ul>
          {!current.access.canUndo ? (
            <p role="status">{current.access.reason}</p>
          ) : (
            <label className="my-3 flex items-start gap-2">
              <input
                type="checkbox"
                checked={confirmedRevision === confirmationKey}
                disabled={inFlight || uncertain}
                onChange={(event) =>
                  setConfirmedRevision(event.target.checked ? confirmationKey : null)
                }
              />{t("musicPreparationUndo.undoThisUnusedPreparation")}</label>
          )}
        </>
      )}
      {notice && (
        <p role="status" className="my-2 break-words">
          {notice}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          disabled={
            !current?.access.canUndo ||
            confirmedRevision !== confirmationKey ||
            inFlight ||
            uncertain
          }
          onClick={beginUndo}
        >
          <UiIcon name="undo" />
          {inFlight ? t("musicPreparationUndo.undoing") : t("musicPreparationUndo.undoPreparation")}
        </Button>
        <Button
          variant="ghost"
          disabled={inFlight || review.isFetching || !online}
          onClick={async () => {
            setConfirmedRevision(null);
            setUncertain(false);
            await onUndone();
            await review.refetch();
          }}
        >
          <UiIcon name="refresh" />{t("musicPreparationUndo.refreshReview")}</Button>
        <Button variant="ghost" disabled={inFlight} onClick={cancelUndo}>{t("musicPreparationUndo.cancel")}</Button>
      </div>
    </fieldset>
  );
}
