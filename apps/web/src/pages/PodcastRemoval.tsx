import { useLayoutEffect, useRef, useState } from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button } from "../components/ui/index.js";
import { t } from "../i18n/messages.js";

type RemovalTicket = Readonly<{
  kind: "unsubscribe" | "recycle";
  episodeId: string | undefined;
  fileAssetId: string | undefined;
  actorId: string;
  showId: string;
  epoch: number;
  connectivity: number;
  /** frozen with the confirmation: replace with the feed's revision (no tombstone ACK) */
  replaceWithRevision?: boolean;
}>;

export function PodcastRemoval({
  kind,
  episodeId,
  fileAssetId,
  actorId,
  showId,
  canDelete,
  onComplete,
  replaceWithRevision = false,
}: {
  kind: "unsubscribe" | "recycle";
  episodeId?: string;
  fileAssetId?: string;
  actorId: string | null;
  showId: string;
  canDelete: boolean;
  /** `note` explains a revision replacement whose download could not be queued */
  onComplete: (note?: string) => void;
  /** recycle the file to download the feed's revised enclosure (keeps monitoring, no tombstone) */
  replaceWithRevision?: boolean;
}) {
  const qc = useQueryClient();
  const resourceKey = ["podcast-removal", showId, episodeId ?? "subscription"] as const;
  const replacing = kind === "recycle" && replaceWithRevision;
  const busy = useIsMutating({ mutationKey: resourceKey }) > 0;
  const current = useRef({ kind, episodeId, fileAssetId, actorId, showId, canDelete });
  const epoch = useRef(1);
  const connectivity = useRef(1);
  const alive = useRef(true);
  const pending = useRef<RemovalTicket | null>(null);
  const completionNote = useRef<string | undefined>(undefined);
  if (
    current.current.actorId !== actorId ||
    current.current.showId !== showId ||
    current.current.kind !== kind ||
    current.current.episodeId !== episodeId ||
    current.current.fileAssetId !== fileAssetId ||
    current.current.canDelete !== canDelete
  ) {
    epoch.current += 1;
    current.current = { kind, episodeId, fileAssetId, actorId, showId, canDelete };
  }
  const [confirmation, setConfirmation] = useState<RemovalTicket | null>(null);
  const [error, setError] = useState<{ epoch: number; message: string } | null>(null);
  const [sending, setSending] = useState(false);
  useLayoutEffect(() => {
    alive.current = true;
    const revoke = () => {
      epoch.current += 1;
      connectivity.current += 1;
      setConfirmation(null);
      setError(null);
    };
    window.addEventListener("offline", revoke);
    window.addEventListener("online", revoke);
    return () => {
      alive.current = false;
      epoch.current += 1;
      window.removeEventListener("offline", revoke);
      window.removeEventListener("online", revoke);
    };
  }, []);
  const isCurrent = (ticket: RemovalTicket) =>
    alive.current &&
    current.current.canDelete &&
    epoch.current === ticket.epoch &&
    connectivity.current === ticket.connectivity &&
    current.current.actorId === ticket.actorId &&
    current.current.showId === ticket.showId &&
    current.current.kind === ticket.kind &&
    current.current.episodeId === ticket.episodeId &&
    current.current.fileAssetId === ticket.fileAssetId;
  const requestCurrent = (ticket: RemovalTicket) =>
    pending.current === ticket && isCurrent(ticket) && navigator.onLine !== false;
  const cancel = () => {
    epoch.current += 1;
    setConfirmation(null);
    setError(null);
  };
  const removal = useMutation({
    mutationKey: resourceKey,
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: RemovalTicket) => {
      if (!requestCurrent(ticket))
        throw new Error(t("podcastRemoval.goOnlineAndReviewThe"));
      if (ticket.kind === "recycle" && (!ticket.episodeId || !ticket.fileAssetId))
        throw new Error(t("podcastRemoval.reviewTheEpisodeAttachmentBefore"));
      const base = `/podcasts/${encodeURIComponent(ticket.showId)}`;
      const [session, mode, detail, episode] = await Promise.all([
        api<{ user?: { id?: unknown; role?: unknown } } | null>("/auth/session"),
        api<{ observe?: unknown } | null>("/operations/observe"),
        api<{ show?: { identityId?: unknown } } | null>(`${base}?limit=1`),
        ticket.kind === "recycle"
          ? api<{
              episode?: { identityId?: unknown; showIdentityId?: unknown; fileAssetId?: unknown };
            } | null>(`${base}/episodes/${encodeURIComponent(ticket.episodeId!)}`)
          : Promise.resolve(null),
      ]);
      if (
        !requestCurrent(ticket) ||
        session?.user?.id !== ticket.actorId ||
        session?.user?.role !== "admin" ||
        mode?.observe !== false ||
        detail?.show?.identityId !== ticket.showId ||
        (ticket.kind === "recycle" &&
          (episode?.episode?.identityId !== ticket.episodeId ||
            episode?.episode?.showIdentityId !== ticket.showId ||
            episode?.episode?.fileAssetId !== ticket.fileAssetId))
      )
        throw new Error(t("podcastRemoval.unsubscribeAuthorityChangedReviewThe"));
      // Once dispatched, the confirmation is consumed; Cancel cannot undo a committed DELETE.
      setConfirmation(null);
      setSending(true);
      if (ticket.kind === "recycle") {
        const result = await api<{
          removed?: unknown;
          reason?: unknown;
          tombstoneId?: unknown;
          download?: { queued?: unknown; reason?: unknown };
        } | null>(`${base}/episodes/${encodeURIComponent(ticket.episodeId!)}/file`, {
          method: "DELETE",
          body: JSON.stringify({
            expectedFileAssetId: ticket.fileAssetId,
            ...(ticket.replaceWithRevision === true ? { replaceWithRevision: true } : {}),
          }),
        });
        if (result?.removed === false && typeof result.reason === "string" && result.reason)
          throw new Error(result.reason);
        // A revision replacement deliberately records no tombstone: the episode is re-wanted.
        if (ticket.replaceWithRevision === true && result?.removed === true) {
          completionNote.current =
            result.download?.queued === true
              ? undefined
              : t("residual.the_old_file_was_recycled_but_the_download_was_not_q_63cf25", { value0: typeof result.download?.reason === "string" ? result.download.reason : t("residual.unknown_reason_2767f1") });
          return ticket;
        }
        if (
          result?.removed !== true ||
          typeof result.tombstoneId !== "string" ||
          !result.tombstoneId ||
          result.tombstoneId.length > 200
        )
          throw new Error(t("podcastRemoval.recycleAcknowledgementIsUnavailableRefre"));
        return ticket;
      }
      const result = await api<{
        ok?: unknown;
        filesKept?: unknown;
        episodesRemoved?: unknown;
      } | null>(base, { method: "DELETE" });
      if (
        result?.ok !== true ||
        result.filesKept !== true ||
        typeof result.episodesRemoved !== "number" ||
        !Number.isSafeInteger(result.episodesRemoved) ||
        result.episodesRemoved < 0
      )
        throw new Error(
          t("podcastRemoval.unsubscribeAcknowledgementIsUnavailableR")
        );
      return ticket;
    },
    onSuccess: (ticket) => {
      if (!isCurrent(ticket) || pending.current !== ticket) return;
      setConfirmation(null);
      onComplete(completionNote.current);
      completionNote.current = undefined;
    },
    onError: (cause, ticket) => {
      if (!isCurrent(ticket)) return;
      setError({
        epoch: ticket.epoch,
        message:
          cause instanceof Error ? cause.message : t("podcastRemoval.unsubscribeFailedReviewThePodcast"),
      });
    },
    onSettled: (_result, _cause, ticket) => {
      if (pending.current !== ticket) return;
      pending.current = null;
      if (alive.current) setSending(false);
    },
  });
  const begin = () => {
    if (!actorId || !canDelete || pending.current || qc.isMutating({ mutationKey: resourceKey }))
      return;
    setError(null);
    setConfirmation(
      Object.freeze({
        kind,
        episodeId,
        fileAssetId,
        actorId,
        showId,
        epoch: epoch.current,
        connectivity: connectivity.current,
        ...(kind === "recycle" && replaceWithRevision ? { replaceWithRevision: true } : {}),
      })
    );
  };
  const submit = () => {
    if (
      !confirmation ||
      !isCurrent(confirmation) ||
      pending.current ||
      qc.isMutating({ mutationKey: resourceKey })
    )
      return;
    pending.current = confirmation;
    removal.mutate(confirmation);
  };
  return (
    <div
      role="group"
      aria-label={
        kind === "unsubscribe"
          ? t("podcastRemoval.unsubscribePodcast")
          : replacing
            ? t("podcastRemoval.replaceEpisodeFileWithThe")
            : t("podcastRemoval.recycleEpisodeFile")
      }
      className="flex flex-wrap items-center gap-2"
    >
      {confirmation && isCurrent(confirmation) ? (
        <>
          <Button
            variant="danger"
            className={kind === "unsubscribe" ? "min-w-40" : "min-w-24"}
            style={kind === "recycle" ? { backgroundColor: "var(--color-raised)" } : undefined}
            disabled={!canDelete || busy}
            onClick={submit}
          >
            {kind === "unsubscribe"
              ? t("podcastRemoval.confirmUnsubscribe")
              : replacing
                ? t("podcastRemoval.confirmReplace")
                : t("podcastRemoval.confirm")}
          </Button>
          <Button variant="ghost" disabled={sending} onClick={cancel}>{t("podcastRemoval.cancel")}</Button>
        </>
      ) : (
        <Button
          variant={kind === "unsubscribe" ? "danger" : "ghost"}
          className={kind === "unsubscribe" ? "min-w-40" : "min-w-24"}
          disabled={!canDelete || busy}
          onClick={begin}
        >
          {sending
            ? kind === "unsubscribe"
              ? t("podcastRemoval.unsubscribing")
              : t("podcastRemoval.removing")
            : kind === "unsubscribe"
              ? t("podcastRemoval.unsubscribe")
              : replacing
                ? t("podcastRemoval.getRevisedVersion")
                : t("podcastRemoval.removeFile")}
        </Button>
      )}
      {error?.epoch === epoch.current && (
        <p role="alert" className="basis-full text-sm text-danger">
          {error.message}
        </p>
      )}
    </div>
  );
}
