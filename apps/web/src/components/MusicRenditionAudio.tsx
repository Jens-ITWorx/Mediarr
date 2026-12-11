import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { musicRenditionAcquisitionRootLabel } from "../lib/music-rendition-acquisition.js";
import {
  audioBase,
  audioReviewPath,
  parseAudioReview,
  parseAudioAck,
  audioAnalyzeBody,
  createAudioTicket,
  audioTicketIsCurrent,
  compareRenditionAudioTags,
  type AudioTarget,
  type AudioTicket,
} from "../lib/music-rendition-audio.js";
import { Button, StateChip } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { JobFeedback } from "./JobFeedback.js";
import { MusicRenditionTagCopy } from "./MusicRenditionTagCopy.js";
import { observedTagCopyMode } from "../lib/music-rendition-tag-copy.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

export function MusicRenditionAudio({
  target,
  trackLabel,
  parentCurrent,
  parentRevision,
  onBack,
  onPostPending,
  onQueued,
}: {
  target: AudioTarget;
  trackLabel: string;
  parentCurrent: boolean;
  parentRevision: number;
  onBack: () => void;
  onPostPending: (pending: boolean) => void;
  onQueued: () => Promise<unknown>;
}) {
  const session = useSession();
  const [tagCopyOpen, setTagCopyOpen] = useState(false);
  const tagCopyFocus = useRef(false);
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const actorId = session.data?.user.id ?? null;
  const role = session.data?.user.role ?? null;
  const feedbackScope = JSON.stringify([target, actorId, role, session.isError]);
  const feedbackOwner = useRef<string | null>(null);
  if (feedbackOwner.current !== feedbackScope) feedbackOwner.current = null;
  const scope = JSON.stringify([
    target,
    actorId,
    role,
    session.isError,
    parentCurrent,
    parentRevision,
    trackLabel,
  ]);
  const live = useRef({
    scope,
    generation: 0,
    connectivity: 0,
    alive: true,
    actorId,
    role,
    parentCurrent,
    sessionError: session.isError,
  });
  const confirmation = useRef<string | null>(null);
  if (live.current.scope !== scope) {
    live.current.scope = scope;
    live.current.generation++;
    confirmation.current = null;
  }
  Object.assign(live.current, { actorId, role, parentCurrent, sessionError: session.isError });
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const pending = useRef<AudioTicket | null>(null);
  const postOwner = useRef<AudioTicket | null>(null);
  useEffect(() => {
    live.current.alive = true;
    const unsubscribe = onlineManager.subscribe(() => {
      live.current.connectivity++;
      confirmation.current = null;
    });
    return () => {
      live.current.alive = false;
      live.current.generation++;
      unsubscribe();
    };
  }, []);
  const enabled =
    online &&
    parentCurrent &&
    session.isSuccess &&
    !session.isError &&
    role === "admin" &&
    !!actorId;
  const review = useQuery({
    queryKey: [
      "music-rendition-audio-review",
      scope,
      live.current.generation,
      live.current.connectivity,
    ],
    enabled,
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      parseAudioReview(await api<unknown>(audioReviewPath(target), { signal }), target, actorId!),
  });
  const current = enabled && review.isSuccess && review.fetchStatus === "idle" ? review.data : null;
  const eligible =
    current?.file.access.canAnalyze && !current.file.missing && current.file.revision;
  const key = eligible
    ? JSON.stringify([scope, live.current.generation, live.current.connectivity, current])
    : null;
  const isCurrent = (ticket: AudioTicket) =>
    audioTicketIsCurrent(ticket, live.current, onlineManager.isOnline(), confirmation.current);
  const mutation = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: AudioTicket) => {
      let sent = false;
      try {
        if (pending.current !== ticket || !isCurrent(ticket)) throw new Error(t("musicRenditionAudio.reviewChanged"));
        const [actor, fresh, mode, observe] = await Promise.all([
          session.refetch(),
          review.refetch(),
          api<{ semantics?: { mode?: unknown } }>("/operations/mode"),
          api<{ observe?: unknown }>("/operations/observe"),
        ]);
        if (
          !isCurrent(ticket) ||
          !actor.isSuccess ||
          actor.isError ||
          actor.data?.user.id !== ticket.actorId ||
          actor.data.user.role !== "admin" ||
          !fresh.isSuccess ||
          fresh.isError ||
          mode?.semantics?.mode !== "normal" ||
          observe?.observe !== false
        )
          throw new Error(t("musicRenditionAudio.currentReviewRequired"));
        const view = parseAudioReview(fresh.data, ticket.review.target, ticket.actorId);
        if (JSON.stringify(view) !== JSON.stringify(ticket.review))
          throw new Error(t("musicRenditionAudio.reviewChanged"));
        const body = audioAnalyzeBody(view, ticket.actorId);
        if (!isCurrent(ticket)) throw new Error(t("musicRenditionAudio.reviewChanged"));
        postOwner.current = ticket;
        onPostPending(true);
        sent = true;
        const ack = parseAudioAck(
          await api<unknown>(`${audioBase(ticket.review.target)}/audio-analyze`, {
            method: "POST",
            body: JSON.stringify(body),
          }),
          ticket.review.target
        );
        if (isCurrent(ticket)) {
          feedbackOwner.current = feedbackScope;
          setJobId(ack.jobId);
          setNotice(
            ack.disposition === "reused"
              ? t("residual.existing_audio_analysis_request_retained_12b5f4")
              : t("residual.audio_analysis_queued_for_this_track_70f7be")
          );
          confirmation.current = null;
          void onQueued().catch(() => undefined);
        }
      } catch {
        if (isCurrent(ticket)) {
          feedbackOwner.current = feedbackScope;
          setNotice(
            sent
              ? t("residual.acknowledgement_could_not_be_verified_refresh_before_275d74")
              : t("residual.actor_runtime_mode_or_audio_review_changed_review_ag_ae4a26")
          );
          setUncertain(sent);
          confirmation.current = null;
        }
      } finally {
        if (postOwner.current === ticket) {
          postOwner.current = null;
          onPostPending(false);
        }
        if (pending.current === ticket) {
          pending.current = null;
          if (live.current.alive) setBusy(false);
        }
      }
    },
  });
  const begin = () => {
    if (pending.current || !enabled || !key || !current || uncertain || !actorId) return;
    const ticket = createAudioTicket({
      scope,
      generation: live.current.generation,
      connectivity: live.current.connectivity,
      actorId,
      key,
      review: current,
    });
    confirmation.current = key;
    pending.current = ticket;
    setBusy(true);
    setNotice(null);
    setJobId(null);
    mutation.mutate(ticket);
  };
  const refresh = async () => {
    if (pending.current || !online) return;
    confirmation.current = null;
    setNotice(null);
    const generation = live.current.generation;
    const connectivity = live.current.connectivity;
    const actor = await session.refetch();
    if (
      !live.current.alive ||
      generation !== live.current.generation ||
      connectivity !== live.current.connectivity ||
      !onlineManager.isOnline() ||
      !actor.isSuccess ||
      actor.isError ||
      actor.data?.user.id !== actorId ||
      actor.data.user.role !== "admin"
    )
      return;
    const fresh = await review.refetch();
    if (
      live.current.alive &&
      generation === live.current.generation &&
      connectivity === live.current.connectivity &&
      onlineManager.isOnline() &&
      fresh.isSuccess &&
      !fresh.isError
    )
      setUncertain(false);
  };
  const back = () => {
    if (postOwner.current) return;
    live.current.generation++;
    confirmation.current = null;
    onBack();
  };
  const inspection = current?.file.evidenceStatus === "recorded" ? current.file.inspection : null;
  const fields = current ? compareRenditionAudioTags(current) : [];
  if (tagCopyOpen) {
    return (
      <MusicRenditionTagCopy
        target={target}
        parentCurrent={parentCurrent}
        parentRevision={parentRevision}
        mode={observedTagCopyMode(
          current?.file.evidenceStatus ?? "unavailable",
          inspection?.technical.codec
        )}
        audioRevision={current?.file.revision ?? null}
        onBack={() => {
          tagCopyFocus.current = true;
          setTagCopyOpen(false);
        }}
        onPostPending={onPostPending}
        onQueued={onQueued}
        onRefreshSource={async () => {
          const fresh = await review.refetch();
          return fresh.isSuccess && !fresh.isError;
        }}
      />
    );
  }
  return (
    <div className="min-w-0 text-left text-meta text-ink-2">
      <div className="mb-3 flex items-start justify-between gap-3 border-b border-rule pb-3">
        <div className="min-w-0">
          <h3 className="text-body font-medium text-ink">{t("musicRenditionAudio.trackAudio")}</h3>
          <p className="mt-1 break-words">{trackLabel}</p>
        </div>
        <Button
          variant="ghost"
          className="flex w-11 shrink-0 justify-center px-0"
          title={t("musicRenditionAudio.refreshAudio")}
          aria-label={t("musicRenditionAudio.refreshAudio")}
          disabled={busy || !online}
          onClick={() => void refresh()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>
      {!online ? (
        <p role="status">{t("musicRenditionAudio.networkConnectionUnavailable")}</p>
      ) : session.isError ? (
        <p role="status">{t("musicRenditionAudio.yourSessionCouldNotBe")}</p>
      ) : !session.isSuccess ? (
        <p role="status">{t("musicRenditionAudio.checkingAdministratorAccess")}</p>
      ) : role !== "admin" ? (
        <p role="status">{t("musicRenditionAudio.administratorAccessIsRequired")}</p>
      ) : !parentCurrent ? (
        <p role="status">{t("musicRenditionAudio.theTrackInventoryIsNo")}</p>
      ) : review.isPending || review.isFetching ? (
        <p role="status">{t("musicRenditionAudio.checkingAudioReview")}</p>
      ) : review.isError ? (
        <p role="status">{t("musicRenditionAudio.audioReviewCouldNotBe")}</p>
      ) : current ? (
        <>
          <dl className="grid grid-cols-[minmax(5rem,0.6fr)_minmax(0,1.4fr)] gap-x-3 gap-y-2 border-b border-rule pb-3 [overflow-wrap:anywhere]">
            <dt>{t("musicRenditionAudio.source")}</dt>
            <dd className="">{current.file.fileName}</dd>
            <dt>{t("musicRenditionAudio.root")}</dt>
            <dd>{musicRenditionAcquisitionRootLabel(current.root.label)}</dd>
            <dt>{t("musicRenditionAudio.codec")}</dt>
            <dd>{inspection?.technical.codec ?? t("musicRenditionAudio.unknown")}</dd>
            <dt>{t("musicRenditionAudio.evidence")}</dt>
            <dd>
              <StateChip
                tone={
                  current.file.evidenceStatus === "stale" ||
                  current.file.evidenceStatus === "invalid"
                    ? "warning"
                    : "neutral"
                }
              >
                {current.file.evidenceStatus}
              </StateChip>
            </dd>
            <dt>{t("musicRenditionAudio.libraryArtist")}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">
              {current.catalog.artist ?? t("musicRenditionAudio.unknown")}
            </dd>
          </dl>
          {current.artistCredits?.status === "invalid" && (
            <p className="mt-3 border-l-2 border-warning pl-3" role="status">{t("musicRenditionAudio.unverifiedEditionArtistCredits")}</p>
          )}
          <table className="mt-3 w-full table-fixed border-collapse text-left text-meta [overflow-wrap:anywhere]">
            <caption className="sr-only">{t("musicRenditionAudio.embeddedAudioTagsAndExpected")}</caption>
            <thead>
              <tr className="border-y border-rule text-meta text-ink-3">
                <th scope="col" className="w-1/4 py-2 pr-2 font-medium">{t("musicRenditionAudio.field")}</th>
                <th scope="col" className="py-2 pr-2 font-medium">{t("musicRenditionAudio.embedded")}</th>
                <th scope="col" className="py-2 font-medium">{t("musicRenditionAudio.expectedMetadata")}</th>
              </tr>
            </thead>
            <tbody>
              {fields.map((row) => (
                <tr key={row.label} className="border-b border-rule align-top">
                  <th scope="row" className="py-2 pr-2 font-normal">
                    {row.label}
                  </th>
                  <td className="py-2 pr-2">{row.actual ?? t("musicRenditionAudio.unknown")}</td>
                  <td className="py-2">
                    {row.expected ?? t("musicRenditionAudio.unknown")}
                    {row.status === "different" && (
                      <span className="ml-2 font-medium text-ink">{t("musicRenditionAudio.different")}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {current.file.access.reason && (
            <p className="mt-3 border-l-2 border-warning pl-3" role="status">
              {current.file.access.reason}
            </p>
          )}
          {key && (
            <div className="mt-4 border-t border-rule pt-3">
              <Button
                variant="secondary"
                className="gap-2"
                disabled={busy || uncertain || !enabled}
                onClick={begin}
              >
                <UiIcon name="graphic_eq" />
                {busy ? t("musicRenditionAudio.confirming") : t("musicRenditionAudio.analyzeAudio")}
              </Button>
            </div>
          )}
        </>
      ) : null}
      {enabled && feedbackOwner.current === feedbackScope && notice && (
        <p className="mt-3 border-l-2 border-rule pl-3" role="status">
          {notice}
        </p>
      )}
      {enabled && feedbackOwner.current === feedbackScope && jobId && (
        <div className="mt-3">
          <JobFeedback
            jobId={jobId}
            label={t("musicRenditionAudio.audioAnalysis")}
            refreshKey="music-rendition-audio-review"
            secondRefreshKey="music-rendition-files"
          />
        </div>
      )}
      {enabled && (
        <div className="mt-4 border-t border-rule pt-3">
          <Button
            autoFocus={tagCopyFocus.current}
            variant="ghost"
            className="flex w-11 justify-center px-0"
            title={t("musicRenditionAudio.reviewTaggedCopies")}
            aria-label={t("musicRenditionAudio.reviewTaggedCopies")}
            disabled={postOwner.current !== null}
            onClick={() => {
              if (postOwner.current) return;
              live.current.generation++;
              confirmation.current = null;
              tagCopyFocus.current = false;
              setTagCopyOpen(true);
            }}
          >
            <UiIcon name="file_copy" />
          </Button>
        </div>
      )}
      <div className="mt-4 border-t border-rule pt-3">
        <Button
          variant="ghost"
          className="gap-2"
          disabled={postOwner.current !== null}
          onClick={back}
        >
          <UiIcon name="arrow_back" />{t("musicRenditionAudio.backToRegisteredTracks")}</Button>
      </div>
    </div>
  );
}
