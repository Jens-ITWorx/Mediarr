import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { API_V1 } from "@mediarr/contracts";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import {
  bookImportRecoveryAccess,
  bookImportRecoveryRequest,
  createBookImportRecoveryReview,
  isBookImportRecoveryJobActive,
  parseBookImportRecovery,
  parseBookImportRecoveryAcknowledgement,
  type BookImportRecoveryPage,
  type BookImportRecoveryReview,
} from "../lib/book-import-recovery.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { statusLabel } from "../lib/status-catalog.js";

interface Props {
  workId: string;
  editionId: string;
  editionLabel: string;
  detailReady: boolean;
  ebook: boolean;
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const connected = () => onlineManager.isOnline() && navigator.onLine;
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const visible = () => document.visibilityState === "visible";

/** Keep router/lifecycle hooks isolated until the operator opens this Edition's workflow. */
export function BookImportRecovery(props: Props) {
  const [open, setOpen] = useState(false);
  if (!props.ebook) return null;
  return (
    <>
      <Button
        variant="secondary"
        disabled={!props.detailReady || open}
        aria-label={t("bookImportRecovery.inspectRetainedImportsFor", { editionLabel: props.editionLabel })}
        title={t("bookImportRecovery.retainedImports")}
        onClick={() => setOpen(true)}
      >
        <UiIcon name="restore" />
        <span className="sr-only">{t("bookImportRecovery.retainedImports")}</span>
      </Button>
      {open && (
        <RecoveryDialog
          key={`${props.workId}:${props.editionId}`}
          {...props}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

interface Token {
  generation: number;
  epoch: number;
  kind: "refresh" | "recover";
}
function RecoveryDialog(props: Props & { onClose: () => void }) {
  const client = useQueryClient(),
    router = useRouter();
  const online = useSyncExternalStore(subscribeOnline, connected, () => false);
  const detailKey = ["books", "work", props.workId] as const;
  const listKey = ["books", "import-recovery", props.workId, props.editionId] as const;
  const endpoint = `/books/works/${props.workId}/editions/${props.editionId}/import-fulfillments`;
  const list = useQuery<BookImportRecoveryPage>({
    queryKey: listKey,
    enabled: false,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const parsed = parseBookImportRecovery(
        await api<unknown>(endpoint),
        props.workId,
        props.editionId
      );
      if (!parsed) throw new Error(t("bookImportRecovery.recoveryInspectionCouldNotBe"));
      return parsed;
    },
  });
  const [busy, setBusy] = useState(false),
    [postPending, setPostPending] = useState(false);
  const [blocked, setBlocked] = useState(true),
    [notice, setNotice] = useState("");
  const [review, setReview] = useState<{
    item: BookImportRecoveryReview;
    actor: string;
    context: string;
  } | null>(null);
  const [knownJob, setKnownJob] = useState<{ planId: string; jobId: string } | null>(null);
  const lifecycle = useRef({ generation: 0, epoch: 0, alive: false });
  const active = useRef<Token | null>(null),
    postRef = useRef(false);
  useConfigurationNavigationGuard(false, postPending, "A Book recovery request is in progress.");

  function current() {
    const idle = (key: readonly string[]) => {
      const state = client.getQueryState(key);
      return state?.status === "success" && state.fetchStatus === "idle";
    };
    const state = bookImportRecoveryAccess({
      workId: props.workId,
      editionId: props.editionId,
      detail: client.getQueryData(detailKey),
      detailReady: props.detailReady && idle(detailKey),
      session: client.getQueryData(["session"]),
      sessionReady: idle(["session"]),
      observe: client.getQueryData(["operations-observe"]),
      observeReady: idle(["operations-observe"]),
    });
    return {
      ...state,
      page: idle(listKey)
        ? parseBookImportRecovery(client.getQueryData(listKey), props.workId, props.editionId)
        : null,
    };
  }
  function invalidate(message: string) {
    lifecycle.current.epoch++;
    setBlocked(true);
    setReview(null);
    setKnownJob(null);
    setNotice(message);
    if (!postRef.current) {
      active.current = null;
      setBusy(false);
    }
  }
  function begin(kind: Token["kind"]): Token {
    lifecycle.current.epoch++;
    const token = { ...lifecycle.current, kind };
    active.current = token;
    setBusy(true);
    return token;
  }
  function alive(token: Token) {
    return (
      lifecycle.current.alive &&
      token.generation === lifecycle.current.generation &&
      token.epoch === lifecycle.current.epoch &&
      connected() &&
      visible()
    );
  }
  function finish(token: Token) {
    // Invalidation retires ACK adoption, but an issued POST keeps its lock until it settles.
    if (!lifecycle.current.alive || active.current !== token) return;
    active.current = null;
    postRef.current = false;
    setBusy(false);
    setPostPending(false);
  }

  async function fresh(token: Token) {
    if (!alive(token)) return null;
    for (const queryKey of [["session"], ["operations-observe"], detailKey, listKey]) {
      await client.cancelQueries({ queryKey, exact: true });
      if (!alive(token)) return null;
    }
    const [session, observe, firstDetail, raw] = await Promise.all([
      api<unknown>("/auth/session"),
      api<unknown>("/operations/observe"),
      api<unknown>(`/books/works/${props.workId}`),
      api<unknown>(endpoint),
    ]);
    if (!alive(token)) return null;
    const page = parseBookImportRecovery(raw, props.workId, props.editionId);
    if (!page) throw new Error(t("bookImportRecovery.unverifiedInspection"));
    const previous = current().page;
    const watchedPlans = new Set(
      previous?.imports
        .filter((row) => isBookImportRecoveryJobActive(row.job))
        .map((row) => row.planId)
    );
    if (knownJob) watchedPlans.add(knownJob.planId);
    const terminal = page.imports.some(
      (row) => watchedPlans.has(row.planId) && row.job && !isBookImportRecoveryJobActive(row.job)
    );
    // Read detail after terminal job evidence, not concurrently with its final attachment.
    const detail = terminal ? await api<unknown>(`/books/works/${props.workId}`) : firstDetail;
    if (!alive(token)) return null;
    const access = bookImportRecoveryAccess({
      workId: props.workId,
      editionId: props.editionId,
      detail,
      detailReady: true,
      session,
      sessionReady: true,
      observe,
      observeReady: true,
    });
    if (!access.inspect) throw new Error(t("bookImportRecovery.currentScopeOrSessionUnavailable"));
    client.setQueryData(["session"], session);
    client.setQueryData(["operations-observe"], observe);
    client.setQueryData(detailKey, detail);
    if (!alive(token)) return null;
    client.setQueryData(listKey, page);
    return { ...access, page, terminal };
  }

  async function refresh(poll = false) {
    if (active.current || postRef.current || !connected() || !visible()) return;
    const actor = current().actor;
    const token = begin("refresh");
    setReview(null);
    setBlocked(true);
    if (!poll) setNotice(t("residual.refreshing_imports_2cbd8b"));
    try {
      const state = await fresh(token);
      if (!alive(token)) return;
      if (!state || (actor && state.actor !== actor)) throw new Error(t("bookImportRecovery.actorChanged"));
      if (state.terminal) {
        for (const queryKey of [["wanted"], ["activity"], ["activity-detail"], ["jobs"]])
          await client.invalidateQueries({ queryKey, refetchType: "none" });
        if (!alive(token)) return;
      }
      if (knownJob) {
        const job = state.page.imports.find((row) => row.planId === knownJob.planId)?.job;
        if (!job || job.id !== knownJob.jobId) throw new Error(t("bookImportRecovery.queuedJobCouldNotBe"));
        if (!isBookImportRecoveryJobActive(job)) {
          setKnownJob(null);
        }
        setNotice(t("residual.recovery_job_value0_d162db", { value0: job.status }));
      } else setNotice("");
      setBlocked(false);
    } catch {
      if (alive(token))
        invalidate(t("residual.current_imports_or_permissions_could_not_be_verified_23e9b0"));
    } finally {
      finish(token);
    }
  }

  useLayoutEffect(() => {
    lifecycle.current = { generation: lifecycle.current.generation + 1, epoch: 0, alive: true };
    void refresh();
    return () => {
      lifecycle.current.alive = false;
      lifecycle.current.epoch++;
      active.current = null;
    };
  }, [props.workId, props.editionId]);

  useLayoutEffect(() => {
    const interrupted = () =>
      invalidate(
        postRef.current
          ? t("residual.recovery_outcome_is_unknown_refresh_required_324085")
          : t("residual.recovery_review_interrupted_refresh_required_7ca026")
      );
    const offline = () => interrupted();
    const visibility = () => {
      if (!visible()) interrupted();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (postRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const unsubscribe = onlineManager.subscribe((value) => {
      if (!value) interrupted();
    });
    const route = router.subscribe("onBeforeNavigate", () => {
      if (!postRef.current) interrupted();
    });
    window.addEventListener("offline", offline);
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      unsubscribe();
      route();
      window.removeEventListener("offline", offline);
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [router]);

  useLayoutEffect(() => {
    const signature = () => {
      const session = client.getQueryData<unknown>(["session"]);
      const user = record(session) && record(session.user) ? session.user : null;
      const mode = client.getQueryData<unknown>(["operations-observe"]);
      return JSON.stringify([
        user?.id,
        user?.role,
        record(mode) ? mode.observe : null,
        current().context,
      ]);
    };
    let previous = signature();
    const watched = new Set(
      [["session"], ["operations-observe"], detailKey].map((key) => JSON.stringify(key))
    );
    return client.getQueryCache().subscribe((event) => {
      if (!watched.has(JSON.stringify(event.query.queryKey))) return;
      const next = signature();
      if (next === previous) return;
      previous = next;
      // A manual/polling refresh adopts a new snapshot; a reviewed request cannot inherit it.
      if (active.current?.kind !== "refresh")
        invalidate(
          postRef.current
            ? t("residual.recovery_outcome_is_unknown_refresh_required_324085")
            : t("residual.permissions_or_edition_context_changed_refresh_requi_4d7642")
        );
    });
  }, [client, props.workId, props.editionId]);

  const state = current();
  const activeJobs =
    state.page?.imports.some((row) => isBookImportRecoveryJobActive(row.job)) ?? false;
  useEffect(() => {
    if (blocked || busy || !online || !state.inspect || (!knownJob && !activeJobs)) return;
    const timer = window.setTimeout(() => {
      void refresh(true);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [blocked, busy, online, state.inspect, activeJobs, knownJob, list.dataUpdatedAt]);

  const reviewCurrent =
    !!review &&
    state.recover &&
    state.actor === review.actor &&
    state.context === review.context &&
    !!state.page &&
    !!bookImportRecoveryRequest(review.item, state.page);
  async function recover() {
    if (!review || active.current || postRef.current || blocked || knownJob || !reviewCurrent)
      return;
    const selected = review;
    const token = begin("recover");
    setNotice(t("residual.checking_current_import_and_permissions_7d97fb"));
    try {
      const latest = await fresh(token);
      if (!alive(token)) return;
      const request = latest ? bookImportRecoveryRequest(selected.item, latest.page) : null;
      if (
        !request ||
        !latest?.recover ||
        latest.actor !== selected.actor ||
        latest.context !== selected.context
      )
        throw new Error(t("bookImportRecovery.reviewChanged"));
      const dispatch = current();
      if (
        !dispatch.recover ||
        dispatch.actor !== selected.actor ||
        dispatch.context !== selected.context ||
        !dispatch.page ||
        !bookImportRecoveryRequest(selected.item, dispatch.page)
      )
        throw new Error(t("bookImportRecovery.currentReviewChanged"));
      postRef.current = true;
      setPostPending(true);
      setNotice(t("residual.requesting_recovery_ca2fde"));
      const response = await fetch(`${API_V1}${endpoint}/${selected.item.row.planId}/recover`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      if (!alive(token)) return;
      if (response.status !== 202) throw new Error(t("bookImportRecovery.unconfirmedRecoveryRequest"));
      const acknowledgement = parseBookImportRecoveryAcknowledgement(
        await response.json(),
        selected.item
      );
      if (!alive(token)) return;
      const currentState = current();
      if (
        !acknowledgement ||
        !currentState.recover ||
        currentState.actor !== selected.actor ||
        currentState.context !== selected.context
      )
        throw new Error(t("bookImportRecovery.unverifiedRecoveryAcknowledgement"));
      setKnownJob({ planId: acknowledgement.planId, jobId: acknowledgement.jobId });
      setReview(null);
      setBlocked(false);
      setNotice(
        acknowledgement.status === "reused" ? t("residual.existing_recovery_job_queued_236f79") : t("residual.recovery_queued_1e147b")
      );
      for (const queryKey of [["activity"], ["activity-detail"], ["jobs"]])
        void client.invalidateQueries({ queryKey, refetchType: "none" });
    } catch {
      if (
        lifecycle.current.alive &&
        lifecycle.current.generation === token.generation &&
        active.current === token
      )
        invalidate(
          postRef.current
            ? t("residual.recovery_outcome_is_unknown_refresh_required_324085")
            : t("residual.import_review_or_permissions_changed_no_request_sent_699d27")
        );
    } finally {
      finish(token);
    }
  }

  return (
    <WorkspaceDialog
      open
      title={t("bookImportRecovery.retainedBookImports")}
      width="2xl"
      closeDisabled={postPending}
      onClose={() => {
        if (!postRef.current) {
          lifecycle.current.epoch++;
          props.onClose();
        }
      }}
    >
      <div className="grid min-w-0 gap-3" aria-busy={busy}>
        <div className="flex min-w-0 items-center justify-between gap-3">
          <p className="break-words text-meta font-medium text-ink">{props.editionLabel}</p>
          <Button
            variant="secondary"
            title={t("bookImportRecovery.refreshImports")}
            aria-label={t("bookImportRecovery.refreshImports")}
            disabled={busy || !online}
            onClick={() => void refresh()}
          >
            <UiIcon name="refresh" />
            <span className="sr-only">{t("bookImportRecovery.refreshImports")}</span>
          </Button>
        </div>
        {notice && (
          <p role={blocked ? "alert" : "status"} className="break-words text-meta text-ink-2">
            {notice}
          </p>
        )}
        {!online && (
          <p role="alert" className="text-meta text-danger">{t("bookImportRecovery.offlineRefreshAfterReconnecting")}</p>
        )}
        {!state.recover && state.inspect && (
          <p className="text-meta text-ink-3">{t("bookImportRecovery.recoveryUnavailableInTheCurrent")}</p>
        )}
        {state.page && (
          <>
            {state.page.imports.length === 0 ? (
              <p className="text-meta text-ink-3">{state.page.truncated ? t("bookImportRecovery.noVerifiableRetainedImports") : t("bookImportRecovery.noRetainedImports")}</p>
            ) : (
              <table className="w-full table-fixed border-collapse text-meta">
                <caption className="sr-only">{t("bookImportRecovery.retainedImportsFor", { editionLabel: props.editionLabel })}</caption>
                <thead>
                  <tr className="border-y border-rule text-left text-ink-3">
                    <th className="py-2 font-medium">{t("bookImportRecovery.formatTarget")}</th>
                    <th className="w-28 py-2 font-medium">{t("bookImportRecovery.status")}</th>
                    <th className="w-12">
                      <span className="sr-only">{t("bookImportRecovery.actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {state.page.imports.map((row) => {
                    const eligible = createBookImportRecoveryReview(state.page!, row.planId);
                    return (
                      <tr key={row.planId} className="border-b border-rule align-top">
                        <td className="min-w-0 py-2 pr-2">
                          <span className="font-medium">
                            {row.format?.toUpperCase() ?? t("bookImportRecovery.unknown")}
                          </span>
                          <div className="break-all text-meta text-ink-2">
                            {row.targetRelativePath ?? t("bookImportRecovery.unavailable")}
                          </div>
                          {row.reason && (
                            <p className="break-words text-meta text-ink-3">{row.reason}</p>
                          )}
                          {row.createdAt && (
                            <div className="break-words text-meta text-ink-3">
                              {formatDateTime(row.createdAt)}
                            </div>
                          )}
                        </td>
                        <td className="break-words py-2 pr-2 text-meta text-ink-2">
                          {statusLabel(row.status)}
                          {row.job && <div className="mt-1">{t("bookImportRecovery.job", { status: statusLabel(row.job.status) })}</div>}
                          {row.journalStatus && (
                            <div className="mt-1 text-ink-3">{t("bookImportRecovery.journal", { journalStatus: statusLabel(row.journalStatus) })}</div>
                          )}
                        </td>
                        <td className="py-2 text-right">
                          {eligible && (
                            <Button
                              variant="secondary"
                              title={t("bookImportRecovery.reviewOriginalTargetRecovery")}
                              aria-label={t("bookImportRecovery.reviewRecoveryFor", { format: row.format, targetRelativePath: row.targetRelativePath })}
                              disabled={busy || blocked || !state.recover || !online || !!knownJob}
                              onClick={() => {
                                const latest = current();
                                if (
                                  active.current ||
                                  blocked ||
                                  !latest.recover ||
                                  !latest.actor ||
                                  !latest.context ||
                                  !latest.page
                                )
                                  return;
                                const item = createBookImportRecoveryReview(
                                  latest.page,
                                  row.planId
                                );
                                if (item) {
                                  setReview({ item, actor: latest.actor, context: latest.context });
                                  setNotice("");
                                }
                              }}
                            >
                              <UiIcon name="restore" />
                              <span className="sr-only">{t("bookImportRecovery.reviewRecovery")}</span>
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {state.page.truncated && (
              <p className="text-meta text-ink-3">{t("bookImportRecovery.additionalImportRecordsAreNot")}</p>
            )}
          </>
        )}
        {review && (
          <div className="grid min-w-0 gap-2 border-l-2 border-accent pl-3 text-meta">
            <p className="font-medium text-ink">{t("bookImportRecovery.originalEditionRecovery")}</p>
            <p className="break-all text-ink-2">{review.item.row.targetRelativePath}</p>
            <p className="font-mono break-all text-meta text-ink-3">{review.item.row.planId}</p>
            {!reviewCurrent && (
              <p role="alert" className="text-danger">{t("bookImportRecovery.reviewChangedRefreshRequired")}</p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => setReview(null)}>{t("bookImportRecovery.cancelReview")}</Button>
              <Button
                variant="primary"
                disabled={busy || blocked || !online || !reviewCurrent || !!knownJob}
                onClick={() => void recover()}
              >
                <UiIcon name="restore" />
                {postPending ? t("bookImportRecovery.requesting") : t("bookImportRecovery.queueRecovery")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </WorkspaceDialog>
  );
}
