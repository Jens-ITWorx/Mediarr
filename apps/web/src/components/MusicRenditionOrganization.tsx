import { backgroundFailureText } from "../lib/operator-copy.js";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { musicRenditionAcquisitionRootLabel } from "../lib/music-rendition-acquisition.js";
import {
  organizationBase,
  organizationReadPath,
  organizationConfirmBody,
  parseOrganizationReview,
  parseOrganizationHistory,
  parseOrganizationAck,
  parseOrganizationCancelAck,
  type OrganizationTarget,
} from "../lib/music-rendition-organization.js";
import { Button, StateChip } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { JobFeedback } from "./JobFeedback.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
type Ticket = {
  scope: string;
  generation: number;
  connectivity: number;
  actorId: string;
  target: OrganizationTarget;
  key: string;
  mode: "organize" | "recover" | "cancel";
  review?: ReturnType<typeof parseOrganizationReview>;
  operation?: ReturnType<typeof parseOrganizationHistory>["operations"][number];
};
export function MusicRenditionOrganization({
  target,
  trackLabel,
  parentCurrent,
  parentRevision,
  onBack,
  onPostPending,
  onQueued,
}: {
  target: OrganizationTarget;
  trackLabel: string;
  parentCurrent: boolean;
  parentRevision: number;
  onBack: () => void;
  onPostPending: (pending: boolean) => void;
  onQueued: () => Promise<unknown>;
}) {
  const session = useSession();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const actorId = session.data?.user.id ?? null;
  const role = session.data?.user.role ?? null;
  const feedbackScope = JSON.stringify([target, actorId, role, session.isError]);
  const feedbackOwner = useRef<string | null>(null);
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
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<string | null>(null);
  const [selectedMode, setSelectedMode] = useState<"recover" | "cancel">("recover");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const pending = useRef<Ticket | null>(null);
  const postOwner = useRef<Ticket | null>(null);
  useEffect(() => {
    live.current.alive = true;
    const unsubscribe = onlineManager.subscribe(() => {
      live.current.connectivity++;
      confirmation.current = null;
      setConfirmed(null);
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
  const readKey = [scope, live.current.generation, live.current.connectivity];
  const review = useQuery({
    queryKey: ["music-rendition-organization-review", ...readKey],
    enabled,
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      parseOrganizationReview(
        await api<unknown>(organizationReadPath(target, "review"), { signal }),
        target,
        actorId!
      ),
  });
  const history = useQuery({
    queryKey: ["music-rendition-organization-history", ...readKey],
    enabled,
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      parseOrganizationHistory(
        await api<unknown>(organizationReadPath(target, "history"), { signal }),
        target
      ),
  });
  const current = enabled && review.isSuccess && review.fetchStatus === "idle" ? review.data : null;
  const records =
    enabled && history.isSuccess && history.fetchStatus === "idle" ? history.data.operations : [];
  const selectedOperation =
    records.find(
      (row) =>
        row.planId === selectedPlan && (selectedMode === "recover" ? row.canRecover : row.canCancel)
    ) ?? null;
  const recovery = selectedMode === "recover" ? selectedOperation : null;
  const cancellation = selectedMode === "cancel" ? selectedOperation : null;
  const key = selectedOperation
    ? JSON.stringify([
        scope,
        live.current.generation,
        live.current.connectivity,
        selectedMode,
        selectedOperation,
      ])
    : current?.status === "ready" && current.access.canOrganize
      ? JSON.stringify([scope, live.current.generation, live.current.connectivity, current])
      : null;
  const isCurrent = (ticket: Ticket) =>
    onlineManager.isOnline() &&
    live.current.alive &&
    live.current.parentCurrent &&
    !live.current.sessionError &&
    live.current.role === "admin" &&
    live.current.actorId === ticket.actorId &&
    live.current.scope === ticket.scope &&
    live.current.generation === ticket.generation &&
    live.current.connectivity === ticket.connectivity &&
    confirmation.current === ticket.key;
  const mutation = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: Ticket) => {
      let sent = false;
      try {
        if (pending.current !== ticket || !isCurrent(ticket)) throw new Error(t("musicRenditionOrganization.reviewChanged"));
        const [actor, fresh, mode, observe] = await Promise.all([
          session.refetch(),
          ticket.mode === "organize" ? review.refetch() : history.refetch(),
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
          throw new Error(t("musicRenditionOrganization.currentReviewRequired"));
        if (ticket.mode === "organize") {
          const view = parseOrganizationReview(fresh.data, ticket.target, ticket.actorId);
          if (JSON.stringify(view) !== JSON.stringify(ticket.review) || !view.access.canOrganize)
            throw new Error(t("musicRenditionOrganization.reviewChanged"));
        } else {
          const view = parseOrganizationHistory(fresh.data, ticket.target);
          if (
            !view.operations.some(
              (row) =>
                (ticket.mode === "recover" ? row.canRecover : row.canCancel) &&
                JSON.stringify(row) === JSON.stringify(ticket.operation)
            )
          )
            throw new Error(t("musicRenditionOrganization.recoveryChanged"));
        }
        if (!isCurrent(ticket)) throw new Error(t("musicRenditionOrganization.reviewChanged"));
        postOwner.current = ticket;
        onPostPending(true);
        sent = true;
        const body =
          ticket.mode === "organize"
            ? organizationConfirmBody(ticket.review!)
            : {
                version: 1,
                editionId: ticket.target.editionId,
                fileAssetId: ticket.target.fileAssetId,
                planId: ticket.operation!.planId,
                ...(ticket.mode === "cancel" ? { expectedActorUserId: ticket.actorId } : {}),
              };
        const rawAck = await api<unknown>(
          `${organizationBase(ticket.target)}/${ticket.mode === "organize" ? "organize" : ticket.mode === "recover" ? "organization-recover" : "organization-cancel"}`,
          {
            method: "POST",
            body: JSON.stringify(body),
          }
        );
        const ack =
          ticket.mode === "cancel"
            ? parseOrganizationCancelAck(rawAck, ticket.target, ticket.operation!.planId)
            : parseOrganizationAck(rawAck, ticket.target, ticket.operation?.planId);
        if (isCurrent(ticket)) {
          feedbackOwner.current = feedbackScope;
          setNotice(
            ticket.mode === "organize"
              ? t("residual.organization_queued_for_this_track_42e171")
              : ticket.mode === "recover"
                ? t("residual.metadata_recovery_queued_for_this_plan_4505b1")
                : t("residual.organization_plan_cancelled_24947d")
          );
          setJobId("jobId" in ack ? ack.jobId : null);
          confirmation.current = null;
          setConfirmed(null);
          void onQueued().catch(() => undefined);
          void history.refetch();
          if (ticket.mode === "cancel") void review.refetch();
        }
      } catch {
        if (isCurrent(ticket)) {
          feedbackOwner.current = feedbackScope;
          setNotice(
            sent
              ? t("residual.acknowledgement_could_not_be_verified_refresh_before_275d74")
              : t("residual.actor_runtime_mode_or_review_changed_review_again_e7b1f0")
          );
          setUncertain(sent);
          confirmation.current = null;
          setConfirmed(null);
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
    if (
      pending.current ||
      !enabled ||
      !key ||
      confirmation.current !== key ||
      uncertain ||
      !actorId
    )
      return;
    const ticket: Ticket = freeze({
      scope,
      generation: live.current.generation,
      connectivity: live.current.connectivity,
      actorId,
      key,
      target: structuredClone(target),
      mode: selectedOperation ? selectedMode : "organize",
      ...(selectedOperation
        ? { operation: structuredClone(selectedOperation) }
        : { review: structuredClone(current!) }),
    });
    pending.current = ticket;
    setBusy(true);
    setNotice(null);
    mutation.mutate(ticket);
  };
  const refresh = async () => {
    if (pending.current || !online) return;
    confirmation.current = null;
    setConfirmed(null);
    setNotice(null);
    const actor = await session.refetch();
    if (
      !actor.isSuccess ||
      actor.isError ||
      actor.data?.user.id !== actorId ||
      actor.data.user.role !== "admin"
    )
      return;
    const generation = live.current.generation;
    const [r, h] = await Promise.all([review.refetch(), history.refetch()]);
    if (
      live.current.alive &&
      generation === live.current.generation &&
      onlineManager.isOnline() &&
      r.isSuccess &&
      !r.isError &&
      h.isSuccess &&
      !h.isError
    )
      setUncertain(false);
  };
  const back = () => {
    if (postOwner.current) return;
    live.current.generation++;
    confirmation.current = null;
    onBack();
  };
  return (
    <div className="min-w-0 text-left text-meta text-ink-2">
      <div className="mb-3 flex items-start justify-between gap-3 border-b border-rule pb-3">
        <div className="min-w-0">
          <h3 className="text-body font-medium text-ink">{t("musicRenditionOrganization.trackOrganization")}</h3>
          <p className="mt-1 break-words">{trackLabel}</p>
        </div>
        <Button
          variant="ghost"
          className="flex w-11 shrink-0 justify-center px-0"
          title={t("musicRenditionOrganization.refreshOrganization")}
          aria-label={t("musicRenditionOrganization.refreshOrganization")}
          disabled={busy || !online}
          onClick={() => void refresh()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>
      {!online ? (
        <p role="status">{t("musicRenditionOrganization.networkConnectionUnavailable")}</p>
      ) : session.isError ? (
        <p role="status">{t("musicRenditionOrganization.yourSessionCouldNotBe")}</p>
      ) : !session.isSuccess ? (
        <p role="status">{t("musicRenditionOrganization.checkingAdministratorAccess")}</p>
      ) : role !== "admin" ? (
        <p role="status">{t("musicRenditionOrganization.administratorAccessIsRequired")}</p>
      ) : !parentCurrent ? (
        <p role="status">{t("musicRenditionOrganization.theTrackInventoryIsNo")}</p>
      ) : review.isPending || review.isFetching ? (
        <p role="status">{t("musicRenditionOrganization.checkingOrganizationReview")}</p>
      ) : review.isError ? (
        <p role="status">{t("musicRenditionOrganization.organizationReviewCouldNotBe")}</p>
      ) : current ? (
        <>
          <dl className="grid grid-cols-[minmax(5rem,0.6fr)_minmax(0,1.4fr)] gap-x-3 gap-y-2 border-b border-rule pb-3 [overflow-wrap:anywhere]">
            <dt>{t("musicRenditionOrganization.slot")}</dt>
            <dd className="">{current.slotKey}</dd>
            <dt>{t("musicRenditionOrganization.root")}</dt>
            <dd>{musicRenditionAcquisitionRootLabel(current.root.label)}</dd>
            <dt>{t("musicRenditionOrganization.current")}</dt>
            <dd className="font-mono">{current.currentRelativePath}</dd>
            <dt>{t("musicRenditionOrganization.target")}</dt>
            <dd className="font-mono">{current.proposedRelativePath ?? t("musicRenditionOrganization.reviewRequired")}</dd>
          </dl>
          {current.access.reason && (
            <p className="mt-3 border-l-2 border-warning pl-3" role="status">
              {current.access.reason}
            </p>
          )}
        </>
      ) : null}
      {!!records.length && (
        <div className="mt-4 border-t border-rule pt-3">
          <h4 className="mb-2 font-medium text-ink">{t("musicRenditionOrganization.history")}</h4>
          {records.map((row) => (
            <div key={row.planId} className="border-b border-rule py-2 [overflow-wrap:anywhere]">
              <StateChip tone={row.status === "needs_review" ? "warning" : "neutral"}>
                {row.status}
              </StateChip>
              <p className="mt-1 font-mono text-meta">{row.proposedRelativePath}</p>
              {row.error && <div role="status"><p>{backgroundFailureText(row.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{row.error}</pre></details></div>}
              {row.canRecover && (
                <Button
                  variant="ghost"
                  className="gap-2"
                  disabled={busy || !enabled}
                  onClick={() => {
                    confirmation.current = null;
                    setConfirmed(null);
                    setSelectedPlan(row.planId);
                    setSelectedMode("recover");
                  }}
                >
                  <UiIcon name="restore" />{t("musicRenditionOrganization.reviewRecovery")}</Button>
              )}
              {row.canCancel && (
                <Button
                  variant="ghost"
                  className="gap-2"
                  disabled={busy || !enabled}
                  onClick={() => {
                    confirmation.current = null;
                    setConfirmed(null);
                    setSelectedPlan(row.planId);
                    setSelectedMode("cancel");
                  }}
                >
                  <UiIcon name="cancel" />{t("musicRenditionOrganization.reviewCancellation")}</Button>
              )}
            </div>
          ))}
        </div>
      )}
      {history.isError && (
        <p className="mt-3" role="status">{t("musicRenditionOrganization.organizationHistoryCouldNotBe")}</p>
      )}
      {selectedOperation && (
        <p className="mt-3 text-meta [overflow-wrap:anywhere]">
          {selectedOperation.planId}
        </p>
      )}
      {key && (
        <div className="mt-4 border-t border-rule pt-3">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 shrink-0"
              checked={confirmed === key}
              disabled={busy || uncertain || !enabled}
              onChange={(event) => {
                const value = event.target.checked ? key : null;
                confirmation.current = value;
                setConfirmed(value);
              }}
            />
            <span className="min-w-0 break-words">
              {selectedOperation
                ? cancellation
                  ? t("musicRenditionOrganization.confirmCancellationForThisExact")
                  : t("musicRenditionOrganization.confirmMetadataRecoveryForThis")
                : t("musicRenditionOrganization.confirmOrganizationForThisExact")}
            </span>
          </label>
          <Button
            variant="secondary"
            className="mt-3 gap-2"
            disabled={busy || uncertain || !enabled || confirmed !== key}
            onClick={begin}
          >
            <UiIcon name={cancellation ? "cancel" : recovery ? "restore" : "drive_file_move"} />
            {busy
              ? t("musicRenditionOrganization.confirming")
              : cancellation
                ? t("musicRenditionOrganization.cancelPlan")
                : recovery
                  ? t("musicRenditionOrganization.recoverMetadata")
                  : t("musicRenditionOrganization.organizeTrack")}
          </Button>
          {selectedOperation && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                confirmation.current = null;
                setConfirmed(null);
                setSelectedPlan(null);
              }}
            >{t("musicRenditionOrganization.backToTrackReview")}</Button>
          )}
        </div>
      )}
      {enabled && feedbackOwner.current === feedbackScope && notice && (
        <p className="mt-3 border-l-2 border-rule pl-3" role="status">
          {notice}
        </p>
      )}
      {enabled && feedbackOwner.current === feedbackScope && jobId && (
        <div className="mt-3">
          <JobFeedback
            jobId={jobId}
            label={t("musicRenditionOrganization.trackOrganization")}
            refreshKey="music-rendition-organization-history"
            secondRefreshKey="music-rendition-files"
          />
        </div>
      )}
      <div className="mt-4 border-t border-rule pt-3">
        <Button
          variant="ghost"
          className="gap-2"
          disabled={postOwner.current !== null}
          onClick={back}
        >
          <UiIcon name="arrow_back" />{t("musicRenditionOrganization.backToRegisteredTracks")}</Button>
      </div>
    </div>
  );
}
