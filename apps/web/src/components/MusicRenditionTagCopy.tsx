import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { audioBase, type AudioTarget } from "../lib/music-rendition-audio.js";
import {
  tagCopyReadPath,
  parseTagCopyReview,
  parseTagCopyHistory,
  parseTagCopyRetirement,
  parseTagCopyAck,
  createTagCopyTicket,
  tagCopyTicketIsCurrent,
  tagCopyPreflightBody,
  type TagCopyMode,
  type TagCopyTicket,
} from "../lib/music-rendition-tag-copy.js";
import { Button, StateChip } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { JobFeedback } from "./JobFeedback.js";
import { t } from "../i18n/messages.js";
import { musicTagCopyFields } from "../lib/music-tag-copy-fields.js";
import { musicRetagFieldLabels } from "../lib/music-retag.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();
const queryOptions = {
  networkMode: "always" as const,
  retry: false as const,
  staleTime: 0,
  refetchOnMount: "always" as const,
  refetchOnReconnect: false,
  refetchOnWindowFocus: false,
};
async function readRuntime(signal?: AbortSignal) {
  const options = signal ? { signal } : undefined;
  const [mode, observe] = await Promise.all([
    api<{ semantics?: { mode?: unknown } }>("/operations/mode", options),
    api<{ observe?: unknown }>("/operations/observe", options),
  ]);
  return { mode: mode?.semantics?.mode, observe: observe?.observe };
}

export function MusicRenditionTagCopy({
  target,
  parentCurrent,
  parentRevision,
  mode,
  audioRevision,
  onBack,
  onPostPending,
  onQueued,
  onRefreshSource,
}: {
  target: AudioTarget;
  parentCurrent: boolean;
  parentRevision: number;
  mode: TagCopyMode | null;
  audioRevision: string | null;
  onBack: () => void;
  onPostPending: (pending: boolean) => void;
  onQueued: () => Promise<unknown>;
  onRefreshSource: () => Promise<boolean>;
}) {
  const session = useSession();
  const qc = useQueryClient();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const actorId = session.data?.user.id ?? null;
  const role = session.data?.user.role ?? null;
  const enabled =
    online &&
    parentCurrent &&
    session.isSuccess &&
    !session.isError &&
    role === "admin" &&
    !!actorId;
  const runtime = useQuery({
    ...queryOptions,
    queryKey: ["music-rendition-tag-copy-runtime", actorId, parentRevision],
    enabled,
    queryFn: ({ signal }) => readRuntime(signal),
  });
  const runtimeReady =
    enabled &&
    runtime.isSuccess &&
    !runtime.isFetching &&
    runtime.data.mode === "normal" &&
    runtime.data.observe === false;
  const scope = JSON.stringify([
    target,
    actorId,
    role,
    session.isError,
    parentCurrent,
    parentRevision,
    mode,
    audioRevision,
    runtime.data,
  ]);
  const authorityScope = JSON.stringify([
    target,
    actorId,
    role,
    session.isError,
    parentCurrent,
    parentRevision,
  ]);
  const live = useRef({
    scope,
    authorityScope,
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
  Object.assign(live.current, {
    actorId,
    role,
    parentCurrent,
    authorityScope,
    sessionError: session.isError,
  });
  const [, setConnectionEpoch] = useState(0);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ action: "recover" | "retire"; id: string } | null>(
    null
  );
  const [busy, setBusy] = useState(false);
  const [posting, setPosting] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [feedback, setFeedback] = useState<{
    scope: string;
    jobId: string | null;
    notice: string;
  } | null>(null);
  const feedbackScope = JSON.stringify([target, actorId, role, session.isError]);
  const feedbackOwner = useRef<string | null>(null);
  if (feedbackOwner.current !== feedbackScope) feedbackOwner.current = null;
  const pending = useRef<TagCopyTicket | null>(null);
  const postOwner = useRef<TagCopyTicket | null>(null);
  const commandEpoch = useRef(0);
  const queued = useRef(onQueued);
  queued.current = onQueued;
  useEffect(() => {
    live.current.alive = true;
    const unsubscribe = onlineManager.subscribe(() => {
      live.current.connectivity++;
      confirmation.current = null;
      setConfirmed(null);
      setConnectionEpoch((value) => value + 1);
    });
    return () => {
      live.current.alive = false;
      live.current.generation++;
      unsubscribe();
    };
  }, []);
  const readKey = [scope, live.current.generation, live.current.connectivity];
  const reviewEnabled = enabled && mode !== null && audioRevision !== null;
  const review = useQuery({
    ...queryOptions,
    queryKey: ["music-rendition-tag-copy-review", ...readKey],
    enabled: reviewEnabled,
    queryFn: async ({ signal }) =>
      parseTagCopyReview(
        await api<unknown>(
          tagCopyReadPath(target, "review", { mode: mode!, revision: audioRevision! }),
          { signal }
        ),
        target,
        actorId!,
        mode!,
        audioRevision!
      ),
  });
  const history = useQuery({
    ...queryOptions,
    queryKey: ["music-rendition-tag-copy-history", ...readKey],
    enabled,
    queryFn: async ({ signal }) =>
      parseTagCopyHistory(
        await api<unknown>(tagCopyReadPath(target, "history"), { signal }),
        target,
        actorId!
      ),
  });
  const current = reviewEnabled && review.isSuccess && !review.isFetching ? review.data : null;
  const ledger = enabled && history.isSuccess && !history.isFetching ? history.data : null;
  const operation =
    ledger?.operations.find(
      (row) =>
        selected !== null &&
        row.derivationId === selected?.id &&
        (selected.action === "recover" ? row.canRecover : row.canRetire)
    ) ?? null;
  const retirementEnabled = enabled && selected?.action === "retire" && !!operation;
  const retirement = useQuery({
    ...queryOptions,
    queryKey: ["music-rendition-tag-copy-retirement", ...readKey, operation, selected?.action],
    enabled: retirementEnabled,
    queryFn: async ({ signal }) =>
      parseTagCopyRetirement(
        await api<unknown>(
          tagCopyReadPath(target, "retirement-review", { derivationId: operation!.derivationId }),
          { signal }
        ),
        target,
        actorId!,
        operation!.mode,
        operation!.derivationId
      ),
  });
  const retirementView =
    retirementEnabled && retirement.isSuccess && !retirement.isFetching ? retirement.data : null;
  const intent = selected
    ? operation && (selected.action === "recover" || retirementView?.preview.status === "ready")
      ? selected.action === "recover"
        ? { action: "recover" as const, operation }
        : { action: "retire" as const, operation, retirement: retirementView! }
      : null
    : current?.preview.status === "ready"
      ? { action: "create" as const, review: current }
      : null;
  const key =
    intent && ledger && runtimeReady
      ? JSON.stringify([scope, live.current.generation, live.current.connectivity, intent, ledger])
      : null;
  const consentBasis = useRef<string | null>(null);
  if (consentBasis.current !== key) {
    consentBasis.current = key;
    confirmation.current = null;
  }
  const isCurrent = (ticket: TagCopyTicket) =>
    tagCopyTicketIsCurrent(ticket, live.current, onlineManager.isOnline(), confirmation.current);
  const visibleFeedback =
    enabled && feedbackOwner.current === feedbackScope && feedback?.scope === feedbackScope
      ? feedback
      : null;
  const status = useQuery<{ status: string }>({
    queryKey: ["job-feedback", visibleFeedback?.jobId],
    enabled: false,
  });
  const terminalSeen = useRef(new Set<string>());
  useEffect(() => {
    const id = visibleFeedback?.jobId;
    if (
      !id ||
      !["succeeded", "failed", "cancelled"].includes(status.data?.status ?? "") ||
      terminalSeen.current.has(id)
    )
      return;
    terminalSeen.current.add(id);
    confirmation.current = null;
    setConfirmed(null);
    void qc.invalidateQueries({ queryKey: ["music-rendition-tag-copy-review"] });
    void qc.invalidateQueries({ queryKey: ["music-rendition-tag-copy-retirement"] });
    void queued.current().catch(() => undefined);
  }, [visibleFeedback?.jobId, status.data?.status, qc]);
  const mutation = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: TagCopyTicket) => {
      let sent = false;
      try {
        if (pending.current !== ticket || !isCurrent(ticket)) throw new Error(t("musicRenditionTagCopy.reviewChanged"));
        const actor = await session.refetch();
        if (
          !isCurrent(ticket) ||
          !actor.isSuccess ||
          actor.isError ||
          actor.data?.user.id !== ticket.actorId ||
          actor.data.user.role !== "admin"
        )
          throw new Error(t("musicRenditionTagCopy.actorChanged"));
        const [freshRuntime, freshHistory, freshReview, freshRetirement] = await Promise.all([
          readRuntime(),
          api<unknown>(tagCopyReadPath(ticket.target, "history")),
          ticket.action === "create"
            ? api<unknown>(
                tagCopyReadPath(ticket.target, "review", {
                  mode: ticket.mode,
                  revision: ticket.review.preview.expectedRevision,
                })
              )
            : undefined,
          ticket.action === "retire"
            ? api<unknown>(
                tagCopyReadPath(ticket.target, "retirement-review", {
                  derivationId: ticket.operation.derivationId,
                })
              )
            : undefined,
        ]);
        if (!isCurrent(ticket) || freshRuntime.mode !== "normal" || freshRuntime.observe !== false)
          throw new Error(t("musicRenditionTagCopy.currentReviewRequired"));
        const body = tagCopyPreflightBody(ticket, freshHistory, freshReview, freshRetirement);
        if (!isCurrent(ticket)) throw new Error(t("musicRenditionTagCopy.reviewChanged"));
        postOwner.current = ticket;
        setPosting(true);
        onPostPending(true);
        sent = true;
        const id =
          ticket.action === "create"
            ? ticket.review.preview.derivationId!
            : ticket.operation.derivationId;
        const ack = parseTagCopyAck(
          await api<unknown>(
            `${audioBase(ticket.target)}/${ticket.action === "create" ? "tag-copy" : ticket.action === "recover" ? "tag-copy-recover" : "tag-copy-retire"}`,
            { method: "POST", body: JSON.stringify(body) }
          ),
          ticket.target,
          ticket.mode,
          id
        );
        if (isCurrent(ticket)) {
          feedbackOwner.current = feedbackScope;
          setFeedback({
            scope: feedbackScope,
            jobId: ack.jobId,
            notice:
              ack.disposition === "reused"
                ? t("residual.existing_tagged_copy_request_retained_4d83e3")
                : t("residual.tagged_copy_request_queued_fbfb7f"),
          });
          confirmation.current = null;
          setConfirmed(null);
          // A second request requires explicit review, even before the ledger advances.
          setUncertain(true);
        } else if (live.current.alive) setUncertain(true);
      } catch {
        if (sent && live.current.alive) setUncertain(true);
        if (isCurrent(ticket)) {
          feedbackOwner.current = feedbackScope;
          setFeedback({
            scope: feedbackScope,
            jobId: null,
            notice: sent
              ? t("residual.acknowledgement_could_not_be_verified_refresh_before_275d74")
              : t("residual.actor_runtime_mode_or_review_changed_refresh_and_rev_4557f6"),
          });
          confirmation.current = null;
          setConfirmed(null);
        }
      } finally {
        if (postOwner.current === ticket) {
          postOwner.current = null;
          onPostPending(false);
          if (live.current.alive) setPosting(false);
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
      !runtimeReady ||
      !key ||
      confirmation.current !== key ||
      !intent ||
      !ledger ||
      uncertain ||
      !actorId
    )
      return;
    const ticket = createTagCopyTicket({
      scope,
      generation: live.current.generation,
      connectivity: live.current.connectivity,
      actorId,
      key,
      target,
      mode: intent.action === "create" ? mode! : intent.operation.mode,
      history: ledger,
      ...intent,
    });
    pending.current = ticket;
    commandEpoch.current++;
    setBusy(true);
    setFeedback(null);
    mutation.mutate(ticket);
  };
  const refresh = async () => {
    if (pending.current || !online) return;
    confirmation.current = null;
    setConfirmed(null);
    const authority = live.current.authorityScope;
    const command = commandEpoch.current;
    const connectivity = live.current.connectivity;
    const actor = await session.refetch();
    const stillCurrent = () =>
      live.current.alive &&
      live.current.parentCurrent &&
      live.current.authorityScope === authority &&
      commandEpoch.current === command &&
      live.current.connectivity === connectivity &&
      onlineManager.isOnline();
    if (
      !stillCurrent() ||
      !actor.isSuccess ||
      actor.isError ||
      actor.data?.user.id !== actorId ||
      actor.data.user.role !== "admin"
    )
      return;
    const sourceCurrent = await onRefreshSource();
    if (!sourceCurrent || !stillCurrent()) return;
    try {
      // Source refresh can replace query observers; verify detached reads before clearing uncertainty.
      await Promise.all([
        api<unknown>(tagCopyReadPath(target, "history")).then((value) =>
          parseTagCopyHistory(value, target, actorId!)
        ),
        readRuntime(),
        qc.invalidateQueries({ queryKey: ["music-rendition-tag-copy-history"] }),
        qc.invalidateQueries({ queryKey: ["music-rendition-tag-copy-runtime"] }),
        qc.invalidateQueries({ queryKey: ["music-rendition-tag-copy-review"] }),
        qc.invalidateQueries({ queryKey: ["music-rendition-tag-copy-retirement"] }),
      ]);
      if (stillCurrent()) {
        setUncertain(false);
        if (!visibleFeedback?.jobId) setFeedback(null);
      }
    } catch {
      // Failed refresh never restores the old consent or releases uncertain work.
    }
  };
  const choose = (action: "recover" | "retire" | null, id?: string) => {
    if (postOwner.current) return;
    live.current.generation++;
    confirmation.current = null;
    setConfirmed(null);
    setSelected(action && id ? { action, id } : null);
  };
  const back = () => {
    if (postOwner.current) return;
    live.current.generation++;
    confirmation.current = null;
    onBack();
  };
  const preview = current?.preview;
  const fields = preview?.tags
    ? musicTagCopyFields(preview.tags).map(field => [musicRetagFieldLabels[field], preview.tags!.current[field], preview.tags!.proposed[field] ?? t("musicTagComparison.clearValue")])
    : [];
  return (
    <div className="min-w-0 text-left text-meta text-ink-2 [overflow-wrap:anywhere]">
      <div className="mb-3 flex items-start justify-between gap-3 border-b border-rule pb-3">
        <h3 className="min-w-0 text-body font-medium text-ink">{t("musicRenditionTagCopy.taggedCopies")}</h3>
        <Button
          autoFocus
          variant="ghost"
          className="flex w-11 shrink-0 justify-center px-0"
          title={t("musicRenditionTagCopy.refreshTaggedCopies")}
          aria-label={t("musicRenditionTagCopy.refreshTaggedCopies")}
          disabled={busy || !online}
          onClick={() => void refresh()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>
      {!online ? (
        <p role="status">{t("musicRenditionTagCopy.networkConnectionUnavailable")}</p>
      ) : session.isError ? (
        <p role="status">{t("musicRenditionTagCopy.yourSessionCouldNotBe")}</p>
      ) : !session.isSuccess ? (
        <p role="status">{t("musicRenditionTagCopy.checkingAdministratorAccess")}</p>
      ) : role !== "admin" ? (
        <p role="status">{t("musicRenditionTagCopy.administratorAccessIsRequired")}</p>
      ) : !parentCurrent ? (
        <p role="status">{t("musicRenditionTagCopy.theTrackInventoryIsNo")}</p>
      ) : (
        <>
          {runtime.isError ? (
            <p role="status">{t("musicRenditionTagCopy.runtimeModeCouldNotBe")}</p>
          ) : runtime.isPending ? (
            <p role="status">{t("musicRenditionTagCopy.checkingRuntimeMode")}</p>
          ) : !runtimeReady ? (
            <p role="status">{t("musicRenditionTagCopy.taggedCopyChangesAreUnavailable")}</p>
          ) : null}
          {!selected && (
            <>
              {!reviewEnabled ? (
                <p role="status">{t("musicRenditionTagCopy.recordedFlacOrMp3Evidence")}</p>
              ) : review.isError ? (
                <p role="status">{t("musicRenditionTagCopy.taggedCopyReviewCouldNot")}</p>
              ) : review.isPending || review.isFetching ? (
                <p role="status">{t("musicRenditionTagCopy.checkingTaggedCopyReview")}</p>
              ) : preview ? (
                <>
                  <dl className="grid grid-cols-[minmax(5rem,0.6fr)_minmax(0,1.4fr)] gap-x-3 gap-y-2 border-b border-rule pb-3">
                    <dt>{t("musicRenditionTagCopy.original")}</dt>
                    <dd className="">{preview.originalFileName}</dd>
                    <dt>{t("musicRenditionTagCopy.proposedCopy")}</dt>
                    <dd className="">{preview.proposedFileName ?? t("musicRenditionTagCopy.unavailable")}</dd>
                    <dt>{t("musicRenditionTagCopy.extraBytes")}</dt>
                    <dd>
                      {preview.additionalBytes === null
                        ? t("musicRenditionTagCopy.unknown")
                        : formatBytes(preview.additionalBytes)}
                    </dd>
                    <dt>{t("musicRenditionTagCopy.originalRetained")}</dt>
                    <dd>{t("musicRenditionTagCopy.yes")}</dd>
                  </dl>
                  {!!fields.length && (
                    <table className="mt-3 w-full table-fixed border-collapse text-left text-meta">
                      <caption className="sr-only">{t("musicRenditionTagCopy.currentAndProposedCopyTags")}</caption>
                      <thead>
                        <tr className="border-y border-rule">
                          <th className="w-1/4 py-2 pr-2 font-medium">{t("musicRenditionTagCopy.field")}</th>
                          <th className="py-2 pr-2 font-medium">{t("musicRenditionTagCopy.current")}</th>
                          <th className="py-2 font-medium">{t("musicRenditionTagCopy.proposed")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {fields.map(([label, before, after]) => (
                          <tr key={label} className="border-b border-rule align-top">
                            <th className="py-2 pr-2 font-normal">{label}</th>
                            <td className="py-2 pr-2">{before ?? t("musicRenditionTagCopy.unknown")}</td>
                            <td className="py-2">{after ?? t("musicRenditionTagCopy.unknown")}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {preview.reason && (
                    <p className="mt-3 border-l-2 border-warning pl-3" role="status">
                      {preview.reason}
                    </p>
                  )}
                </>
              ) : null}
            </>
          )}
          <section className="mt-4 border-t border-rule pt-3" aria-label={t("musicRenditionTagCopy.taggedCopyHistory")}>
            <h4 className="mb-2 font-medium text-ink">{t("musicRenditionTagCopy.history")}</h4>
            {history.isError ? (
              <p role="status">{t("musicRenditionTagCopy.taggedCopyHistoryCouldNot")}</p>
            ) : history.isPending || history.isFetching ? (
              <p role="status">{t("musicRenditionTagCopy.checkingTaggedCopyHistory")}</p>
            ) : ledger?.operations.length === 0 ? (
              <p>{t("musicRenditionTagCopy.noTaggedCopiesRecorded")}</p>
            ) : null}
            {ledger?.operations.map((row) => (
              <div key={row.derivationId} className="border-b border-rule py-2">
                <StateChip tone={row.status === "needs_review" ? "warning" : "neutral"}>
                  {row.status}
                </StateChip>
                <p className="mt-1">{t("musicRenditionTagCopy.registeredCopy")}
                  <span className="">{row.derivedFileName ?? t("musicRenditionTagCopy.notRegistered")}</span>
                </p>
                <p>{t("musicRenditionTagCopy.originalRetainedYes")}</p>
                <div className="mt-1 flex flex-wrap gap-2">
                  {row.canRecover && (
                    <Button
                      variant="ghost"
                      className="gap-2"
                      disabled={busy || !runtimeReady}
                      onClick={() => choose("recover", row.derivationId)}
                    >
                      <UiIcon name="restore" />{t("musicRenditionTagCopy.reviewRecovery")}</Button>
                  )}
                  {row.canRetire && (
                    <Button
                      variant="ghost"
                      className="gap-2"
                      disabled={busy || !runtimeReady}
                      onClick={() => choose("retire", row.derivationId)}
                    >
                      <UiIcon name="inventory_2" />{t("musicRenditionTagCopy.reviewRetirement")}</Button>
                  )}
                </div>
              </div>
            ))}
          </section>
          {selected && (
            <div className="mt-4 border-t border-rule pt-3">
              <h4 className="font-medium text-ink">
                {selected.action === "recover" ? t("musicRenditionTagCopy.copyRecovery") : t("musicRenditionTagCopy.interruptedCopyRetirement")}
              </h4>
              <p className="mt-1 text-meta">{selected.id}</p>
              {!operation ? (
                <p role="status">{t("musicRenditionTagCopy.thisOperationIsNoLonger")}</p>
              ) : selected.action === "retire" ? (
                retirement.isError ? (
                  <p role="status">{t("musicRenditionTagCopy.retirementReviewCouldNotBe")}</p>
                ) : !retirementView ? (
                  <p role="status">{t("musicRenditionTagCopy.checkingRetirementReview")}</p>
                ) : (
                  <>
                    <dl className="mt-2 grid grid-cols-[minmax(5rem,0.6fr)_minmax(0,1.4fr)] gap-x-3 gap-y-2">
                      <dt>{t("musicRenditionTagCopy.original")}</dt>
                      <dd className="">{retirementView.preview.originalFileName}</dd>
                      <dt>{t("musicRenditionTagCopy.retainedWorkingCopy")}</dt>
                      <dd className="">
                        {retirementView.preview.workingCopyFileName ?? t("musicRenditionTagCopy.noneRecorded")}
                      </dd>
                      <dt>{t("musicRenditionTagCopy.originalRetained")}</dt>
                      <dd>{t("musicRenditionTagCopy.yes")}</dd>
                    </dl>
                    {retirementView.preview.reason && (
                      <p className="mt-3" role="status">
                        {retirementView.preview.reason}
                      </p>
                    )}
                  </>
                )
              ) : null}
              <Button
                variant="ghost"
                className="mt-2 gap-2"
                disabled={posting}
                onClick={() => choose(null)}
              >
                <UiIcon name="arrow_back" />{t("musicRenditionTagCopy.backToTaggedCopyReview")}</Button>
            </div>
          )}
          {key && (
            <div className="mt-4 border-t border-rule pt-3">
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={confirmed === key && confirmation.current === key}
                  disabled={busy || uncertain}
                  onChange={(event) => {
                    const value = event.target.checked ? key : null;
                    confirmation.current = value;
                    setConfirmed(value);
                  }}
                />
                <span className="min-w-0">
                  {intent?.action === "retire"
                    ? t("musicRenditionTagCopy.confirmRetirementOfThisInterrupted")
                    : intent?.action === "recover"
                      ? t("musicRenditionTagCopy.confirmRecoveryOfThisExact")
                      : t("musicRenditionTagCopy.confirmATaggedCopyRetain")}
                </span>
              </label>
              <Button
                variant="secondary"
                className="mt-3 gap-2"
                disabled={busy || uncertain || confirmed !== key || confirmation.current !== key}
                onClick={begin}
              >
                <UiIcon
                  name={
                    intent?.action === "recover"
                      ? "restore"
                      : intent?.action === "retire"
                        ? "inventory_2"
                        : "file_copy"
                  }
                />
                {busy
                  ? t("musicRenditionTagCopy.confirming")
                  : intent?.action === "recover"
                    ? t("musicRenditionTagCopy.recoverTaggedCopy")
                    : intent?.action === "retire"
                      ? t("musicRenditionTagCopy.retireInterruptedCopy")
                      : t("musicRenditionTagCopy.createTaggedCopy")}
              </Button>
            </div>
          )}
          {uncertain && (
            <p className="mt-3" role="status">{t("musicRenditionTagCopy.refreshBeforeAnotherRequest")}</p>
          )}
        </>
      )}
      {visibleFeedback && (
        <p className="mt-3 border-l-2 border-rule pl-3" role="status">
          {visibleFeedback.notice}
        </p>
      )}
      {visibleFeedback?.jobId && (
        <JobFeedback
          jobId={visibleFeedback.jobId}
          label={t("musicRenditionTagCopy.taggedCopy")}
          refreshKey="music-rendition-tag-copy-history"
          secondRefreshKey="music-rendition-audio-review"
        />
      )}
      <div className="mt-4 border-t border-rule pt-3">
        <Button variant="ghost" className="gap-2" disabled={posting} onClick={back}>
          <UiIcon name="arrow_back" />{t("musicRenditionTagCopy.backToTrackAudio")}</Button>
      </div>
    </div>
  );
}
