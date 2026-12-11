import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "@tanstack/react-router";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import {
  requireLibraryBatchAuthority,
  isCurrentLibraryAdmin,
} from "../lib/library-batch-authority.js";
import { useObserveMode, OBSERVE_QUERY_KEY } from "../lib/observe-mode.js";
import { previewRole } from "../lib/view-as-role.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import {
  domainImportListPath,
  domainImportRequest,
  parseDomainImportAcknowledgement,
  parseDomainImportDetail,
  parseDomainImportPage,
  resolvesUnknownDomainImport,
  type DomainImportRecoveryDetail,
} from "../lib/domain-import-recovery.js";
import { formatDateTime } from "../lib/format.js";
import { statusLabel } from "../lib/status-catalog.js";
import { t } from "../i18n/messages.js";
import { Button, Panel, QueryErrorState } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { JobFeedback } from "./JobFeedback.js";
import { UiIcon } from "./UiIcon.js";

const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const onlineNow = () => onlineManager.isOnline() && navigator.onLine;
const terminal = (status: string | undefined) =>
  ["succeeded", "failed", "cancelled"].includes(status ?? "");
const domainLabel = (domain: DomainImportRecoveryDetail["domain"]) => {
  switch (domain) {
    case "podcast":
      return t("domainImportRecovery.podcast");
    case "periodical":
      return t("domainImportRecovery.periodical");
    case "creator":
      return t("domainImportRecovery.creator");
    case "comic":
      return t("domainImportRecovery.comic");
  }
};

/** Original-plan review only. The generated C facts/evidence/footer geometry stays in the shared shell. */
export function DomainImportRecovery({ scope }: { scope: readonly [string, boolean] }) {
  const client = useQueryClient(),
    session = useSession(),
    observe = useObserveMode();
  const online = useSyncExternalStore(subscribeOnline, onlineNow, () => false);
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const cursor = pages.at(-1) ?? null;
  const listKey = ["domain-import-completions", ...scope, "admin", cursor] as const;
  const [refused, setRefused] = useState(false),
    [selected, setSelected] = useState<string | null>(null);
  const [review, setReview] = useState<DomainImportRecoveryDetail | null>(null);
  const [busy, setBusy] = useState(false),
    [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [unknown, setUnknown] = useState<{ planId: string; priorReviewId: string | null } | null>(
    null
  );
  const [job, setJob] = useState<{ jobId: string; planId: string } | null>(null);
  const life = useRef({ alive: true, epoch: 0 }),
    lock = useRef(false),
    postStarted = useRef(false);
  const readAbort = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLElement | null>(null),
    restoreFocus = useRef(false),
    fallback = useRef<HTMLButtonElement>(null);
  const previousObserve = useRef(observe.data?.observe);
  useConfigurationNavigationGuard(false, pending, t("domainImportRecovery.pendingNavigation"));
  const inspect =
    session.isSuccess &&
    session.data?.user.role === "admin" &&
    isCurrentLibraryAdmin(client, scope) &&
    previewRole() === null &&
    !refused;
  const list = useQuery({
    queryKey: listKey,
    enabled: inspect,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      try {
        const value = parseDomainImportPage(
          await api<unknown>(domainImportListPath(cursor), { signal })
        );
        if (!value) throw new Error(t("domainImportRecovery.invalid"));
        return value;
      } catch (error) {
        refuse(error);
        throw error;
      }
    },
  });
  const jobStatus = useQuery<{ status: string }>({
    queryKey: ["job-feedback", job?.jobId ?? "domain-import-none"],
    enabled: false,
    queryFn: () => api(`/jobs/${job!.jobId}`),
  });
  const jobActive = job !== null && !terminal(jobStatus.data?.status);

  function current() {
    const state = client.getQueryState(["session"]);
    return (
      life.current.alive &&
      onlineNow() &&
      document.visibilityState === "visible" &&
      previewRole() === null &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated &&
      isCurrentLibraryAdmin(client, scope)
    );
  }
  function refuse(error: unknown) {
    if (!(error instanceof ApiRequestError) || ![401, 403].includes(error.status)) return;
    if (life.current.alive) {
      setRefused(true);
      setReview(null);
    }
    void client.invalidateQueries({ queryKey: ["session"] });
  }
  function retire() {
    life.current.epoch++;
    readAbort.current?.abort();
    setReview(null);
  }
  function close() {
    if (postStarted.current) return;
    retire();
    setSelected(null);
    restoreFocus.current = true;
  }
  useLayoutEffect(() => {
    if (selected || busy || pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (
      trigger.current?.isConnected &&
      !trigger.current.matches(":disabled") &&
      trigger.current.getClientRects().length
    )
      trigger.current.focus();
    else fallback.current?.focus();
    trigger.current = null;
  }, [selected, busy, pending]);
  useEffect(() => {
    life.current.alive = true;
    const interrupt = () => {
      retire();
      if (life.current.alive)
        setNotice(
          t(postStarted.current ? "domainImportRecovery.unknown" : "domainImportRecovery.stale")
        );
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") interrupt();
    };
    const off = onlineManager.subscribe((value) => {
      if (!value) interrupt();
    });
    window.addEventListener("pagehide", interrupt);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      life.current.alive = false;
      life.current.epoch++;
      readAbort.current?.abort();
      off();
      window.removeEventListener("pagehide", interrupt);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  useEffect(() => {
    if (!inspect) {
      retire();
      setSelected(null);
      setJob(null);
    }
  }, [
    session.data?.user.id,
    session.data?.user.role,
    session.isError,
    refused,
    scope[0],
    scope[1],
  ]);
  useEffect(() => {
    const value = observe.data?.observe;
    if (previousObserve.current !== undefined && previousObserve.current !== value) retire();
    previousObserve.current = value;
  }, [observe.data?.observe]);
  useEffect(() => {
    if (jobStatus.isError) refuse(jobStatus.error);
  }, [jobStatus.isError, jobStatus.error]);

  async function authority(epoch: number, mutate: boolean) {
    const [who, mode] = await Promise.all([session.refetch(), observe.refetch()]);
    const readScope = mixedReadScope(who.data);
    if (
      !life.current.alive ||
      epoch !== life.current.epoch ||
      who.isError ||
      who.data?.user.role !== "admin" ||
      !readScope ||
      readScope[0] !== scope[0] ||
      readScope[1] !== scope[1] ||
      !current()
    )
      throw new Error(t("domainImportRecovery.stale"));
    if (mutate) {
      if (mode.isError || client.getQueryState(OBSERVE_QUERY_KEY)?.fetchStatus !== "idle")
        throw new Error(t("domainImportRecovery.modeBlocked"));
      requireLibraryBatchAuthority(client, scope, true);
    }
    setRefused(false);
  }
  async function readReview(planId: string, epoch: number) {
    await authority(epoch, false);
    const controller = new AbortController();
    readAbort.current?.abort();
    readAbort.current = controller;
    const value = parseDomainImportDetail(
      await api<unknown>(`/import-completions/${planId}/recovery`, { signal: controller.signal }),
      planId
    );
    if (!value) throw new Error(t("domainImportRecovery.invalid"));
    if (epoch !== life.current.epoch || !current())
      throw new Error(t("domainImportRecovery.stale"));
    return value;
  }
  async function openReview(planId: string) {
    if (lock.current || !inspect || !onlineNow()) return;
    if (!selected)
      trigger.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    retire();
    const epoch = life.current.epoch;
    lock.current = true;
    setBusy(true);
    setSelected(planId);
    setNotice("");
    try {
      const value = await readReview(planId, epoch);
      setReview(value);
      if (unknown?.planId === planId && resolvesUnknownDomainImport(value, unknown.priorReviewId))
        setUnknown(null);
      if (value.recoveryAttempt?.status != null)
        setJob({ jobId: value.recoveryAttempt.jobId, planId: value.planId });
    } catch (error) {
      refuse(error);
      if (life.current.alive && epoch === life.current.epoch)
        setNotice(t("domainImportRecovery.readFailed"));
    } finally {
      lock.current = false;
      if (life.current.alive) setBusy(false);
    }
  }
  async function reload() {
    if (lock.current) return;
    retire();
    const epoch = life.current.epoch;
    lock.current = true;
    setBusy(true);
    try {
      await authority(epoch, false);
      await list.refetch({ throwOnError: true });
    } catch (error) {
      refuse(error);
      if (life.current.alive) setNotice(t("domainImportRecovery.readFailed"));
    } finally {
      lock.current = false;
      if (life.current.alive) setBusy(false);
    }
  }
  async function submit() {
    if (
      lock.current ||
      !review ||
      !current() ||
      !observe.mutationsAllowed ||
      jobActive ||
      unknown?.planId === review.planId
    )
      return;
    const selectedReview = review;
    retire();
    const epoch = life.current.epoch;
    lock.current = true;
    setBusy(true);
    setPending(true);
    postStarted.current = false;
    setNotice("");
    try {
      const fresh = await readReview(selectedReview.planId, epoch);
      const payload = domainImportRequest(selectedReview, fresh);
      if (!payload) {
        setReview(fresh);
        setNotice(t("domainImportRecovery.changed"));
        return;
      }
      await authority(epoch, true);
      if (epoch !== life.current.epoch || !current())
        throw new Error(t("domainImportRecovery.stale"));
      postStarted.current = true;
      const raw = await api<unknown>(`/import-completions/${selectedReview.planId}/recovery`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const ack = parseDomainImportAcknowledgement(raw, selectedReview.planId);
      if (!ack || epoch !== life.current.epoch || !current())
        throw new Error(t("domainImportRecovery.unknown"));
      setJob({ jobId: ack.jobId, planId: ack.planId });
      setUnknown(null);
      setReview(null);
      setSelected(null);
      restoreFocus.current = true;
      setNotice(t("domainImportRecovery.queued"));
      void client.invalidateQueries({ queryKey: ["domain-import-completions"] });
      void client.invalidateQueries({ queryKey: ["activity"] });
    } catch (error) {
      refuse(error);
      if (life.current.alive) {
        const knownRefusal = error instanceof ApiRequestError && error.definitiveRefusal;
        if (postStarted.current && !knownRefusal)
          setUnknown({
            planId: selectedReview.planId,
            priorReviewId: selectedReview.recoveryAttempt?.reviewId ?? null,
          });
        setReview(null);
        setNotice(
          t(
            postStarted.current && !knownRefusal
              ? "domainImportRecovery.unknown"
              : "domainImportRecovery.changed"
          )
        );
      }
    } finally {
      postStarted.current = false;
      lock.current = false;
      if (life.current.alive) {
        setBusy(false);
        setPending(false);
      }
    }
  }
  const reason =
    review?.reason === "already_completed"
      ? t("domainImportRecovery.completed")
      : review?.reason === "original_job_active"
        ? t("domainImportRecovery.active")
        : review?.reason === "original_plan_invalidated"
          ? t("domainImportRecovery.invalidated")
          : review?.reason === "recovery_job_active"
            ? t("domainImportRecovery.recoveryActive")
            : review?.reason === "recovery_job_unknown"
              ? t("domainImportRecovery.recoveryUnknown")
              : null;
  const canSubmit =
    inspect &&
    !session.isFetching &&
    online &&
    observe.mutationsAllowed &&
    !busy &&
    !jobActive &&
    !!review?.canRequest &&
    unknown?.planId !== review?.planId;
  const rows = inspect && list.isSuccess && !list.isError ? list.data.items : [];
  if (session.data?.user.role !== "admin") return null;
  return (
    <Panel
      id="original-import-recovery"
      title={t("domainImportRecovery.title")}
      description={t("domainImportRecovery.hint")}
    >
      <div className="flex justify-end">
        <Button
          ref={fallback}
          variant="secondary"
          disabled={busy || !online}
          onClick={() => void reload()}
        >
          {t("domainImportRecovery.refresh")}
        </Button>
      </div>
      {notice && (
        <p role="status" className="mt-3 text-meta text-ink-2">
          {notice}{" "}
          <Link to="/activity" className="underline">
            {t("domainImportRecovery.activity")}
          </Link>
        </p>
      )}
      {!inspect ? (
        <p role="status" className="mt-3 text-meta">
          {t("domainImportRecovery.stale")}
        </p>
      ) : list.isError ? (
        <QueryErrorState error={list.error} onRetry={() => void reload()} />
      ) : list.isPending ? (
        <p role="status">{t("common.loading")}</p>
      ) : rows.length === 0 ? (
        <p className="py-4 text-meta text-ink-3">{t("domainImportRecovery.empty")}</p>
      ) : (
        <ul className="mt-3 divide-y divide-rule border-y border-rule">
          {rows.map((item) => (
            <li
              key={item.planId}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0">
                <p className="text-ui">
                  {domainLabel(item.domain)} · {formatDateTime(item.createdAt)}
                </p>
                <p className="text-meta text-ink-3">{statusLabel(item.status)}</p>
                <code className="block break-all text-meta text-ink-3">{item.planId}</code>
              </div>
              <Button
                variant="secondary"
                disabled={busy || !online || jobActive}
                onClick={() => void openReview(item.planId)}
              >
                {t("domainImportRecovery.review")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex justify-between gap-2">
        <Button
          variant="ghost"
          disabled={pages.length < 2 || busy}
          onClick={() => {
            retire();
            setPages((old) => old.slice(0, -1));
          }}
        >
          {t("common.previous")}
        </Button>
        <Button
          variant="ghost"
          disabled={!inspect || !list.data?.nextCursor || list.isError || busy}
          onClick={() => {
            const next = list.data?.nextCursor;
            if (list.isSuccess && next) {
              retire();
              setPages((old) => [...old, next]);
            }
          }}
        >
          {t("common.next")}
        </Button>
      </div>
      {/* Keep acknowledged progress outside both the list and dialog so a completed row can disappear. */}
      {inspect && job && (
        <JobFeedback
          jobId={job.jobId}
          label={t("domainImportRecovery.jobLabel")}
          refreshKey="domain-import-completions"
          secondRefreshKey="activity"
        />
      )}
      <WorkspaceDialog
        open={selected !== null && inspect}
        title={t("domainImportRecovery.dialogTitle")}
        width="2xl"
        closeDisabled={pending}
        onClose={close}
        footerActive
        footer={
          <div className="flex flex-wrap justify-end gap-3">
            <Button variant="secondary" disabled={pending} onClick={close}>
              {t("domainImportRecovery.cancel")}
            </Button>
            <Button variant="primary" disabled={!canSubmit} onClick={() => void submit()}>
              <img
                src="/assets/domain-import-recovery/history-a386aa2fde18.png"
                alt=""
                className="h-4 w-4"
              />
              {t(pending ? "domainImportRecovery.queueing" : "domainImportRecovery.queue")}
            </Button>
          </div>
        }
      >
        {notice && (
          <p role="status" className="mb-3 text-meta text-ink-2">
            {notice}{" "}
            <Link to="/activity" className="underline">
              {t("domainImportRecovery.activity")}
            </Link>
          </p>
        )}
        {!review ? (
          <div className="space-y-3">
            <p role="status">{busy ? t("common.loading") : t("domainImportRecovery.stale")}</p>
            <Button
              disabled={busy || !online || !selected}
              onClick={() => {
                if (selected) void openReview(selected);
              }}
            >
              {t("domainImportRecovery.refresh")}
            </Button>
          </div>
        ) : (
          <>
            <dl className="divide-y divide-rule border-b border-rule">
              {[
                [
                  t("domainImportRecovery.subject"),
                  review.subjectTitle || t("domainImportRecovery.unknownSubject"),
                ],
                [t("domainImportRecovery.domain"), domainLabel(review.domain)],
                [t("domainImportRecovery.status"), statusLabel(review.status)],
                [
                  t("domainImportRecovery.journal"),
                  review.journalStatus === null
                    ? t("domainImportRecovery.unknownValue")
                    : statusLabel(review.journalStatus),
                ],
                [
                  t("domainImportRecovery.origin"),
                  review.originStatus === null
                    ? t("domainImportRecovery.unknownValue")
                    : statusLabel(review.originStatus),
                ],
              ].map(([label, value]) => (
                <div
                  key={label}
                  className="grid grid-cols-1 gap-2 py-4 sm:grid-cols-[9rem_minmax(0,1fr)]"
                >
                  <dt className="text-ui text-ink-3">{label}</dt>
                  <dd className="min-w-0 break-words text-ui">{value}</dd>
                </div>
              ))}
            </dl>
            <div className="mt-5 space-y-4 rounded-control border border-rule p-4">
              <div className="flex items-start gap-3">
                <UiIcon name="info" className="mt-0.5 shrink-0 text-ink-3" />
                <p className="text-ui leading-relaxed">{t("domainImportRecovery.explanation")}</p>
              </div>
              <div className="border-t border-rule pt-3">
                <p className="text-meta text-ink-3">{t("domainImportRecovery.evidence")}</p>
                <code className="mt-2 block break-all text-meta">{review.planId}</code>
                <code className="mt-1 block break-all text-meta text-ink-3">
                  {review.reviewRevision}
                </code>
              </div>
            </div>
            {reason && (
              <p role="status" className="mt-3 text-meta text-warning">
                {reason}
              </p>
            )}
            {(!observe.mutationsAllowed || !online) && (
              <p role="status" className="mt-3 text-meta text-warning">
                {t("domainImportRecovery.modeBlocked")}
              </p>
            )}
            {unknown?.planId === review.planId && (
              <p role="status" className="mt-3 text-meta text-warning">
                {t("domainImportRecovery.unknown")}
              </p>
            )}
          </>
        )}
      </WorkspaceDialog>
    </Panel>
  );
}
