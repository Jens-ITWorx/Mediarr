import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal, flushSync } from "react-dom";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { API_V1 } from "@mediarr/contracts";
import { api } from "../lib/api.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import { isBookImportRecoveryJobActive } from "../lib/book-import-recovery.js";
import {
  bookOrganizationAccess,
  createBookOrganizationCommand,
  parseBookOrganizationAcknowledgement,
  parseBookOrganizationCancellationAcknowledgement,
  parseBookOrganizationHistory,
  parseBookOrganizationReview,
  parseBookOrganizationTarget,
  type BookOrganizationCommand,
  type BookOrganizationHistory,
  type BookOrganizationReview,
  type BookOrganizationTarget,
} from "../lib/book-organization.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface Props {
  workId: string;
  editionId: string;
  editionLabel: string;
  asset: { format: string; partNumber: number | null; file: { id?: string; path: string } };
  ebook: boolean;
  detailReady: boolean;
}
const connected = () => onlineManager.isOnline() && navigator.onLine;
const visible = () => document.visibilityState === "visible";
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Router and mutation hooks mount only when an actual ebook FileAsset is inspected. */
export function BookOrganization(props: Props) {
  const [open, setOpen] = useState(false);
  const target = parseBookOrganizationTarget({
    workIdentityId: props.workId,
    editionId: props.editionId,
    fileAssetId: props.asset.file.id,
    format: props.asset.format,
  });
  if (!props.ebook || props.asset.partNumber !== null || !target) return null;
  const filename = props.asset.file.path.split(/[\\/]/).pop() ?? props.asset.format;
  return (
    <>
      <Button
        variant="secondary"
        title={t("bookOrganization.organizeBookFile")}
        aria-label={t("bookOrganization.organizeFor", { filename, editionLabel: props.editionLabel })}
        disabled={!props.detailReady || open}
        onClick={() => setOpen(true)}
      >
        <UiIcon name="drive_file_move" />
      </Button>
      {open &&
        createPortal(
          <OrganizationDialog
            key={`${target.workIdentityId}:${target.editionId}:${target.fileAssetId}:${target.format}`}
            target={target}
            editionLabel={props.editionLabel}
            detailReady={props.detailReady}
            onClose={() => setOpen(false)}
          />,
          document.body
        )}
    </>
  );
}

interface Token {
  generation: number;
  epoch: number;
  kind: "refresh" | "command";
}
interface Selection {
  command: BookOrganizationCommand;
  reviewed: BookOrganizationReview | BookOrganizationHistory;
  actor: string;
  context: string;
}
function OrganizationDialog(props: {
  target: BookOrganizationTarget;
  editionLabel: string;
  detailReady: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient(),
    router = useRouter();
  const online = useSyncExternalStore(subscribeOnline, connected, () => false);
  const target = props.target;
  const detailKey = ["books", "work", target.workIdentityId] as const;
  const scopeKey = [
    "books",
    "organization",
    target.workIdentityId,
    target.editionId,
    target.fileAssetId,
    target.format,
  ] as const;
  const previewKey = [...scopeKey, "preview"] as const,
    historyKey = [...scopeKey, "history"] as const;
  const endpoint = `/books/works/${target.workIdentityId}/editions/${target.editionId}/files/${target.fileAssetId}/organization`;
  async function loadPreview() {
    const response = await fetch(`${API_V1}${endpoint}?format=${target.format}`, {
      credentials: "same-origin",
    });
    // An active retained operation can make a new preview unavailable without hiding its history.
    if (response.status === 409) return null;
    if (response.status !== 200) throw new Error(t("bookOrganization.organizationPreviewUnavailable"));
    const parsed = parseBookOrganizationReview(await response.json(), target);
    if (!parsed) throw new Error(t("bookOrganization.unverifiedOrganizationPreview"));
    return parsed;
  }
  async function loadHistory() {
    const parsed = parseBookOrganizationHistory(
      await api<unknown>(`${endpoint}/operations?format=${target.format}`),
      target
    );
    if (!parsed) throw new Error(t("bookOrganization.unverifiedOrganizationHistory"));
    return parsed;
  }
  useQuery<BookOrganizationReview | null>({
    queryKey: previewKey,
    queryFn: loadPreview,
    enabled: false,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const historyQuery = useQuery<BookOrganizationHistory>({
    queryKey: historyKey,
    queryFn: loadHistory,
    enabled: false,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [busy, setBusy] = useState(false),
    [postPending, setPostPending] = useState(false);
  const [blocked, setBlocked] = useState(true),
    [notice, setNotice] = useState("");
  const [selection, setSelection] = useState<Selection | null>(null);
  const [knownJob, setKnownJob] = useState<{ planId: string; jobId: string } | null>(null);
  const lifecycle = useRef({ generation: 0, epoch: 0, alive: false });
  const active = useRef<Token | null>(null),
    postRef = useRef(false),
    blockedRef = useRef(true);
  useConfigurationNavigationGuard(
    false,
    postPending,
    "A Book organization request is in progress."
  );

  function block(value: boolean) {
    blockedRef.current = value;
    setBlocked(value);
  }
  function current() {
    const idle = (key: readonly string[]) => {
      const state = client.getQueryState(key);
      return state?.status === "success" && state.fetchStatus === "idle";
    };
    const access = bookOrganizationAccess({
      workId: target.workIdentityId,
      editionId: target.editionId,
      target,
      detail: client.getQueryData(detailKey),
      detailReady: props.detailReady && idle(detailKey),
      session: client.getQueryData(["session"]),
      sessionReady: idle(["session"]),
      observe: client.getQueryData(["operations-observe"]),
      observeReady: idle(["operations-observe"]),
    });
    const rawPreview = client.getQueryData<unknown>(previewKey);
    const preview = idle(previewKey) ? parseBookOrganizationReview(rawPreview, target) : null;
    const history = idle(historyKey)
      ? parseBookOrganizationHistory(client.getQueryData(historyKey), target)
      : null;
    return {
      ...access,
      preview,
      history,
      ready: idle(previewKey) && (rawPreview === null || preview !== null) && history !== null,
    };
  }
  function invalidate(message: string) {
    lifecycle.current.epoch++;
    block(true);
    setSelection(null);
    setKnownJob(null);
    setNotice(message);
    if (!postRef.current) {
      active.current = null;
      setBusy(false);
    }
  }
  function begin(kind: Token["kind"]): Token {
    const token = {
      generation: lifecycle.current.generation,
      epoch: ++lifecycle.current.epoch,
      kind,
    };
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
    // A stale ACK cannot release an issued request's lock before its own fetch has settled.
    if (!lifecycle.current.alive || active.current !== token) return;
    active.current = null;
    postRef.current = false;
    setBusy(false);
    setPostPending(false);
  }
  async function fresh(token: Token) {
    if (!alive(token)) return null;
    const previous = current().history;
    for (const queryKey of [
      ["session"],
      ["operations-observe"],
      detailKey,
      previewKey,
      historyKey,
    ]) {
      await client.cancelQueries({ queryKey, exact: true });
      if (!alive(token)) return null;
    }
    const [session, observe, history] = await Promise.all([
      api<unknown>("/auth/session"),
      api<unknown>("/operations/observe"),
      loadHistory(),
    ]);
    if (!alive(token)) return null;
    // Observe completed job/operation evidence before reading its canonical FileAsset path.
    const [detail, preview] = await Promise.all([
      api<unknown>(`/books/works/${target.workIdentityId}`),
      loadPreview(),
    ]);
    if (!alive(token)) return null;
    const access = bookOrganizationAccess({
      workId: target.workIdentityId,
      editionId: target.editionId,
      target,
      detail,
      detailReady: true,
      session,
      sessionReady: true,
      observe,
      observeReady: true,
    });
    if (!access.inspect) throw new Error(t("bookOrganization.currentOrganizationScopeOrSession"));
    const watched = new Set(
      previous?.operations
        .filter((row) => isBookImportRecoveryJobActive(row.job))
        .map((row) => row.planId)
    );
    if (knownJob) watched.add(knownJob.planId);
    const terminal = history.operations.some(
      (row) => watched.has(row.planId) && row.job && !isBookImportRecoveryJobActive(row.job)
    );
    for (const [key, value] of [
      [["session"], session],
      [["operations-observe"], observe],
      [detailKey, detail],
      [previewKey, preview],
      [historyKey, history],
    ] as const) {
      if (!alive(token)) return null;
      client.setQueryData(key, value);
    }
    return { ...access, preview, history, ready: true, terminal };
  }
  async function refresh(poll = false) {
    if (active.current || postRef.current || !connected() || !visible()) return;
    const actor = current().actor,
      token = begin("refresh");
    setSelection(null);
    block(true);
    if (!poll) setNotice(t("residual.refreshing_organization_7a5b7b"));
    try {
      const snapshot = await fresh(token);
      if (!alive(token)) return;
      if (!snapshot || (actor && actor !== snapshot.actor)) throw new Error(t("bookOrganization.actorChanged"));
      if (snapshot.terminal) {
        for (const queryKey of [["wanted"], ["activity"], ["activity-detail"], ["jobs"]]) {
          await client.invalidateQueries({ queryKey, refetchType: "none" });
          if (!alive(token)) return;
        }
      }
      if (knownJob) {
        const job = snapshot.history.operations.find((row) => row.planId === knownJob.planId)?.job;
        if (!job || job.id !== knownJob.jobId) throw new Error(t("bookOrganization.queuedOrganizationJobChanged"));
        if (!isBookImportRecoveryJobActive(job)) setKnownJob(null);
        setNotice(t("residual.organization_job_value0_c08ea9", { value0: job.status }));
      } else setNotice("");
      block(false);
    } catch {
      if (alive(token))
        invalidate(t("residual.current_organization_or_permissions_could_not_be_ver_710900"));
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
  }, [target.workIdentityId, target.editionId, target.fileAssetId, target.format]);
  useLayoutEffect(() => {
    const interrupt = () =>
      invalidate(
        postRef.current
          ? t("residual.organization_outcome_is_unknown_refresh_required_031505")
          : t("residual.organization_review_interrupted_refresh_required_4b7597")
      );
    const offline = () => interrupt();
    const visibility = () => {
      if (!visible()) interrupt();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (postRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const unsubscribe = onlineManager.subscribe((value) => {
      if (!value) interrupt();
    });
    const route = router.subscribe("onBeforeNavigate", () => {
      if (!postRef.current) interrupt();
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
      const observe = client.getQueryData<unknown>(["operations-observe"]);
      return JSON.stringify([
        user?.id,
        user?.role,
        record(observe) ? observe.observe : null,
        current().context,
        client.getQueryData(previewKey),
        client.getQueryData(historyKey),
      ]);
    };
    let previous = signature();
    const watched = new Set(
      [["session"], ["operations-observe"], detailKey, previewKey, historyKey].map((key) =>
        JSON.stringify(key)
      )
    );
    return client.getQueryCache().subscribe((event) => {
      if (!watched.has(JSON.stringify(event.query.queryKey))) return;
      const next = signature();
      if (next === previous) return;
      previous = next;
      if (active.current?.kind !== "refresh")
        invalidate(
          postRef.current
            ? t("residual.organization_outcome_is_unknown_refresh_required_031505")
            : t("residual.permissions_file_or_organization_review_changed_refr_12bca4")
        );
    });
  }, [client, target.workIdentityId, target.editionId, target.fileAssetId, target.format]);

  const state = current();
  const activeJobs =
    state.history?.operations.some((row) => isBookImportRecoveryJobActive(row.job)) ?? false;
  useEffect(() => {
    if (blocked || busy || !online || !state.inspect || (!knownJob && !activeJobs)) return;
    const timer = window.setTimeout(() => {
      void refresh(true);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [blocked, busy, online, state.inspect, activeJobs, knownJob, historyQuery.dataUpdatedAt]);
  function commandFor(selected: Selection, snapshot: ReturnType<typeof current>) {
    if (
      !snapshot.ready ||
      !snapshot.mutate ||
      snapshot.actor !== selected.actor ||
      snapshot.context !== selected.context
    )
      return null;
    if (
      selected.command.kind === "apply" &&
      snapshot.history?.operations.some((row) => !["completed", "cancelled"].includes(row.status))
    )
      return null;
    const command = createBookOrganizationCommand(
      selected.reviewed,
      selected.command.kind === "apply" ? snapshot.preview : snapshot.history,
      selected.command.kind === "apply" ? undefined : selected.command.planId,
      selected.command.kind === "cancel" ? "cancel" : "recover"
    );
    return command && equal(command, selected.command) ? command : null;
  }
  function select(kind: BookOrganizationCommand["kind"], planId?: string) {
    if (
      blockedRef.current ||
      active.current ||
      postRef.current ||
      knownJob ||
      !connected() ||
      !visible()
    )
      return;
    const latest = current(),
      reviewed = kind === "apply" ? latest.preview : latest.history;
    if (!latest.ready || !latest.mutate || !latest.actor || !latest.context || !reviewed) return;
    const command = createBookOrganizationCommand(
      reviewed,
      reviewed,
      planId,
      kind === "cancel" ? "cancel" : "recover"
    );
    if (!command) return;
    const selected = { command, reviewed, actor: latest.actor, context: latest.context };
    if (!commandFor(selected, latest)) return;
    setSelection(selected);
    setNotice("");
  }
  const selectionCurrent = !!selection && !!commandFor(selection, state);
  async function submit() {
    if (
      !selection ||
      blockedRef.current ||
      active.current ||
      postRef.current ||
      knownJob ||
      !selectionCurrent
    )
      return;
    const selected = selection,
      token = begin("command");
    setNotice(t("residual.checking_current_file_and_permissions_be6e29"));
    try {
      const latest = await fresh(token);
      if (!alive(token)) return;
      const command = latest ? commandFor(selected, latest) : null;
      if (!command || !commandFor(selected, current()))
        throw new Error(t("bookOrganization.reviewedOrganizationChanged"));
      postRef.current = true;
      // Install the router/history blocker before an issued request can outlive this dialog.
      flushSync(() => setPostPending(true));
      if (!alive(token) || !commandFor(selected, current()))
        throw new Error(t("bookOrganization.dispatchInterrupted"));
      setNotice(t("residual.requesting_organization_fd09b6"));
      const suffix = command.kind === "apply" ? "" : `/${command.planId}/${command.kind}`;
      const response = await fetch(`${API_V1}${endpoint}${suffix}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          format: command.format,
          expectedRevision: command.expectedRevision,
        }),
      });
      if (!alive(token)) return;
      if (response.status !== (command.kind === "cancel" ? 200 : 202))
        throw new Error(t("bookOrganization.unconfirmedOrganizationRequest"));
      const raw: unknown = await response.json();
      if (!alive(token)) return;
      const access = current();
      if (!access.mutate || access.actor !== selected.actor || access.context !== selected.context)
        throw new Error(t("bookOrganization.currentAuthorityChanged"));
      if (command.kind === "cancel") {
        if (!parseBookOrganizationCancellationAcknowledgement(raw, command))
          throw new Error(t("bookOrganization.unverifiedRetirementAcknowledgement"));
        setSelection(null);
        block(true);
        setNotice(t("residual.operation_retired_refresh_required_1ec13c"));
      } else {
        const ack = parseBookOrganizationAcknowledgement(raw, command);
        if (!ack) throw new Error(t("bookOrganization.unverifiedOrganizationAcknowledgement"));
        setKnownJob({ planId: ack.planId, jobId: ack.jobId });
        setSelection(null);
        block(false);
        setNotice(
          ack.status === "reused" ? t("residual.existing_organization_job_queued_4e2465") : t("residual.organization_queued_3edefc")
        );
      }
      for (const queryKey of [["activity"], ["activity-detail"], ["jobs"]])
        void client.invalidateQueries({ queryKey, refetchType: "none" });
    } catch {
      if (
        lifecycle.current.alive &&
        token.generation === lifecycle.current.generation &&
        active.current === token
      )
        invalidate(
          postRef.current
            ? t("residual.organization_outcome_is_unknown_refresh_required_031505")
            : t("residual.organization_review_changed_no_request_sent_refresh__ac1c20")
        );
    } finally {
      finish(token);
    }
  }

  const selectedRow =
    selection?.command.kind !== "apply" && selection && "operations" in selection.reviewed
      ? selection.reviewed.operations.find((row) => row.planId === selection.command.planId)
      : null;
  const selectedPreview =
    selection?.command.kind === "apply" && "sourceRelativePath" in selection.reviewed
      ? selection.reviewed
      : null;
  const actionsDisabled = busy || blocked || !online || !state.mutate || !!knownJob;
  const occupied =
    state.history?.operations.some((row) => !["completed", "cancelled"].includes(row.status)) ??
    true;
  return (
    <WorkspaceDialog
      open
      title={t("bookOrganization.bookFileOrganization")}
      width="2xl"
      closeDisabled={postPending}
      onClose={() => {
        if (!postRef.current) {
          lifecycle.current.epoch++;
          props.onClose();
        }
      }}
    >
      <div className="grid min-w-0 gap-4" aria-busy={busy}>
        <div className="flex min-w-0 items-start justify-between gap-3">
          <p className="min-w-0 break-words text-meta font-medium text-ink">
            {props.editionLabel} · {target.format.toUpperCase()}
          </p>
          <Button
            variant="secondary"
            title={t("bookOrganization.refreshOrganization")}
            aria-label={t("bookOrganization.refreshOrganization")}
            disabled={busy || !online}
            onClick={() => void refresh()}
          >
            <UiIcon name="refresh" />
            <span className="sr-only">{t("bookOrganization.refreshOrganization")}</span>
          </Button>
        </div>
        {notice && (
          <p role={blocked ? "alert" : "status"} className="break-words text-meta text-ink-2">
            {notice}
          </p>
        )}
        {!online && (
          <p role="alert" className="text-meta text-danger">{t("bookOrganization.offlineRefreshAfterReconnecting")}</p>
        )}
        {state.inspect && !state.mutate && (
          <p className="text-meta text-ink-3">{t("bookOrganization.organizationUnavailableInTheCurrent")}</p>
        )}
        {state.ready &&
          (state.preview ? (
            <section className="grid min-w-0 gap-2" aria-label={t("bookOrganization.organizationPreview")}>
              <h3 className="text-meta font-medium text-ink">
                {state.preview.status === "unchanged"
                  ? t("bookOrganization.alreadyOrganized")
                  : state.preview.status === "review_required"
                    ? t("bookOrganization.reviewRequired")
                    : t("bookOrganization.currentNaming")}
              </h3>
              <Paths
                before={state.preview.sourceRelativePath}
                after={state.preview.targetRelativePath}
              />
              {state.preview.reason && (
                <p className="break-words text-meta text-ink-3">{state.preview.reason}</p>
              )}
              {state.preview.status === "ready" && (
                <div className="flex justify-end">
                  <Button
                    variant="secondary"
                    disabled={actionsDisabled || !state.preview.canApply || occupied}
                    onClick={() => select("apply")}
                  >
                    <UiIcon name="drive_file_move" />{t("bookOrganization.reviewOrganization")}</Button>
                </div>
              )}
            </section>
          ) : (
            <p className="text-meta text-ink-3">{t("bookOrganization.currentPreviewUnavailable")}</p>
          ))}
        {state.history && (
          <section className="grid min-w-0 gap-2" aria-label={t("bookOrganization.organizationHistory")}>
            <h3 className="text-meta font-medium text-ink">{t("bookOrganization.history")}</h3>
            {state.history.operations.length === 0 ? (
              <p className="text-meta text-ink-3">
                {state.history.truncated
                  ? t("bookOrganization.noVerifiableOperations")
                  : t("bookOrganization.noOrganizationOperations")}
              </p>
            ) : (
              <table className="w-full table-fixed border-collapse text-left text-meta">
                <caption className="sr-only">{t("bookOrganization.bookOrganizationOperations")}</caption>
                <thead>
                  <tr className="border-y border-rule text-ink-3">
                    <th className="py-2 font-medium">{t("bookOrganization.destination")}</th>
                    <th className="w-24 py-2 font-medium">{t("bookOrganization.status")}</th>
                    <th className="w-24">
                      <span className="sr-only">{t("bookOrganization.actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {state.history.operations.map((row) => {
                    const recover = createBookOrganizationCommand(
                      state.history,
                      state.history,
                      row.planId
                    );
                    const retire = createBookOrganizationCommand(
                      state.history,
                      state.history,
                      row.planId,
                      "cancel"
                    );
                    return (
                      <tr key={row.planId} className="border-b border-rule align-top">
                        <td className="min-w-0 py-2 pr-2">
                          <p className="break-all text-ink-2">
                            {row.targetRelativePath ?? t("bookOrganization.unavailable")}
                          </p>
                          <p className="mt-1 break-all text-meta text-ink-3">
                            {row.planId}
                          </p>
                          {row.reason && (
                            <p className="mt-1 break-words text-ink-3">{row.reason}</p>
                          )}
                        </td>
                        <td className="break-words py-2 pr-2 text-ink-2">
                          {row.status.replaceAll("_", " ")}
                          {row.job && <p className="mt-1 text-ink-3">{t("bookOrganization.job", { status: row.job.status })}</p>}
                        </td>
                        <td className="py-2">
                          <div className="flex flex-wrap justify-end gap-1">
                            {recover && (
                              <Button
                                variant="secondary"
                                title={t("bookOrganization.reviewMetadataRecovery")}
                                aria-label={t("bookOrganization.reviewRecoveryFor", { planId: row.planId })}
                                disabled={actionsDisabled}
                                onClick={() => select("recover", row.planId)}
                              >
                                <UiIcon name="restore" />
                                <span className="sr-only">{t("bookOrganization.reviewMetadataRecovery")}</span>
                              </Button>
                            )}
                            {retire && (
                              <Button
                                variant="secondary"
                                title={t("bookOrganization.reviewOperationRetirement")}
                                aria-label={t("bookOrganization.reviewRetirementFor", { planId: row.planId })}
                                disabled={actionsDisabled}
                                onClick={() => select("cancel", row.planId)}
                              >
                                <UiIcon name="cancel" />
                                <span className="sr-only">{t("bookOrganization.reviewOperationRetirement")}</span>
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {state.history.truncated && (
              <p className="text-meta text-ink-3">{t("bookOrganization.additionalOperationRecordsAreNot")}</p>
            )}
          </section>
        )}
        {selection && (
          <section
            className="grid min-w-0 gap-2 border-l-2 border-accent pl-3"
            aria-label={t("bookOrganization.organizationActionReview")}
          >
            <h3 className="text-meta font-medium text-ink">
              {selection.command.kind === "apply"
                ? t("bookOrganization.applyBookOrganization")
                : selection.command.kind === "recover"
                  ? t("bookOrganization.recoverOriginalMetadata")
                  : t("bookOrganization.retireUntouchedOperation")}
            </h3>
            <Paths
              before={
                selectedPreview?.sourceRelativePath ??
                selectedRow?.sourceRelativePath ??
                t("downloadAdoptionPanel.unavailable")
              }
              after={
                selectedPreview?.targetRelativePath ??
                selectedRow?.targetRelativePath ??
                t("downloadAdoptionPanel.unavailable")
              }
            />
            <p className="font-mono break-all text-meta text-ink-3">{selection.command.planId}</p>
            {!selectionCurrent && (
              <p role="alert" className="text-meta text-danger">{t("bookOrganization.reviewChangedRefreshRequired")}</p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => setSelection(null)}>{t("bookOrganization.cancelReview")}</Button>
              <Button
                variant="primary"
                disabled={actionsDisabled || !selectionCurrent}
                onClick={() => void submit()}
              >
                <UiIcon
                  name={
                    selection.command.kind === "apply"
                      ? "drive_file_move"
                      : selection.command.kind === "recover"
                        ? "restore"
                        : "cancel"
                  }
                />
                {postPending
                  ? t("bookOrganization.requesting")
                  : selection.command.kind === "apply"
                    ? t("bookOrganization.applyOrganization")
                    : selection.command.kind === "recover"
                      ? t("bookOrganization.recoverMetadata")
                      : t("bookOrganization.retireOperation")}
              </Button>
            </div>
          </section>
        )}
      </div>
    </WorkspaceDialog>
  );
}

function Paths({ before, after }: { before: string; after: string }) {
  return (
    <dl className="grid min-w-0 gap-2 text-meta">
      <div className="min-w-0">
        <dt className="text-meta text-ink-3">{t("bookOrganization.before")}</dt>
        <dd className="break-all text-ink-2">{before}</dd>
      </div>
      <div className="min-w-0">
        <dt className="text-meta text-ink-3">{t("bookOrganization.after")}</dt>
        <dd className="break-all text-ink-2">{after}</dd>
      </div>
    </dl>
  );
}
