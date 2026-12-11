import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  arrangeProblems,
  isNewSince,
  nextAttemptText,
  problemTypeCounts,
  quarantineAge,
  strikeText,
  type ProblemFilter,
} from "../lib/recovery-list.js";
import { statusLabel } from "../lib/status-catalog.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import {
  Button,
  EmptyState,
  PageHeader,
  Panel,
  QueryErrorState,
  SectionLabel,
  SelectInput,
  StateChip,
  type StateTone,
} from "../components/ui/index.js";
import { BLOCK_REASONS, recoveryActionRoute } from "../lib/recovery-actions.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { mixedReadScope, isCurrentMixedReadScope, useSession } from "../auth.js";
import { requireLibraryBatchAuthority, isCurrentLibraryAdmin } from "../lib/library-batch-authority.js";
import { confirmAction } from "../components/ConfirmHost.js";
import { readRehuntJob, readRehuntReceipt, readRehuntResetReceipt, readRehuntOutcome, rehuntJobTerminal, startRehuntFlow, settleRehuntFlow, type RehuntFlows, type RehuntTracking } from "../lib/recovery-rehunt-flow.js";
import { FailurePatterns } from "../components/FailurePatterns.js";
import { QualityRelaxation } from "../components/QualityRelaxation.js";
import { createRequestId } from "../lib/request-id.js";
import { ReleaseActionHistory } from "../components/ReleaseActionHistory.js";
import { QuarantineContents } from "../components/QuarantineContents.js";
import { QuarantineDecisions } from "../components/QuarantineDecisions.js";
import { DomainImportRecovery } from "../components/DomainImportRecovery.js";

/**
 * Download Problems / Recovery (§17–§20).
 *
 * One question answered in one place: what is broken, why, and what should I do about it. Every row
 * carries its evidence and a recommended action — a bare "import failed" is what makes operators stop
 * trusting automation. There is deliberately no "ban this group" control and no "trust this payload"
 * control; those two buttons would undo the safety work behind this screen.
 */

type ProblemType =
  | "DETERMINISTIC_FAILURE"
  | "TRANSIENT_FAILURE"
  | "SUSPICIOUS_PAYLOAD"
  | "CORRUPT_ARCHIVE"
  | "INVALID_MEDIA"
  | "IMPORT_FAILURE"
  | "TRACKER_FAILURE"
  | "RECONCILIATION_REQUIRED";

interface QuarantineRef {
  id: string;
  quarantinePath: string;
  originalPath: string;
  classification: string;
  reason: string;
  evidence: string[];
}
interface RecoveryAction {
  id: string;
  label: string;
  rationale: string;
  effectful: boolean;
}
interface Problem {
  fingerprint: string;
  problemType: ProblemType;
  releaseTitle: string;
  resourceRef: string | null;
  representation: string | null;
  indexerId: string | null;
  clientName: string | null;
  strikes: number;
  /** OP073: optional for older servers. */
  strikeLimit?: number;
  blocked: boolean;
  latestFailure: string | null;
  category: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  quarantine: QuarantineRef[];
  rehunt: { attempts: number; nextAttemptAt: string | null; exhausted: boolean } | null;
  explanation: string;
  actions: RecoveryAction[];
}
interface PayloadPolicy {
  disclaimer: string;
  failClosed: string;
  classifications: { id: string; meaning: string; example: string; importable: boolean }[];
}

const TYPE_TONE: Record<ProblemType, StateTone> = {
  SUSPICIOUS_PAYLOAD: "danger",
  CORRUPT_ARCHIVE: "danger",
  INVALID_MEDIA: "danger",
  DETERMINISTIC_FAILURE: "danger",
  IMPORT_FAILURE: "warning",
  TRACKER_FAILURE: "warning",
  RECONCILIATION_REQUIRED: "warning",
  TRANSIENT_FAILURE: "info",
};

const CLASS_TONE: Record<string, StateTone> = {
  EXPECTED_MEDIA: "success",
  ALLOWED_SIDECAR: "success",
  SUSPICIOUS: "warning",
  DENIED: "danger",
};

function bytes(n: number): string {
  return formatBytes(Math.max(0, n));
}

const LAST_VISIT_KEY = "mediarr.recovery.lastVisit";

/** OP079: the previous visit's moment, read once; this visit becomes the next "previous". */
function useLastVisit(): number | null {
  const [previous] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem(LAST_VISIT_KEY);
      const value = raw ? Number(raw) : Number.NaN;
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(LAST_VISIT_KEY, String(Date.now()));
    } catch {
      /* private mode: every problem simply reads as seen */
    }
  }, []);
  return previous;
}

export function RecoveryPage() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (session.isError) return <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="RECOVERY_SESSION" />;
  if (!scope) return <p role="status" className="p-5">{t("common.loading")}</p>;
  return <ScopedRecoveryPage key={JSON.stringify([...scope, session.data?.user.role])} scope={scope} role={session.data?.user.role ?? ""} />;
}

function ScopedRecoveryPage({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope);
  const currentAdmin = () => alive.current && isCurrentLibraryAdmin(qc, scope);
  // Shared operation evidence survives ordinary navigation; local UI callbacks still require `alive`.
  const canSettleFlow = () => role === "admin" && isCurrentLibraryAdmin(qc, scope);
  const flowKey = ["recovery-rehunt-tracking", ...scope, role];
  const tracked = useQuery<RehuntFlows>({ queryKey: flowKey, queryFn: async () => ({}), initialData: {}, enabled: false, staleTime: Infinity, gcTime: Infinity });
  const flows = tracked.data ?? {};
  const problemsKey = ["recovery", "problems", ...scope, role];
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const [filter, setFilter] = useState<ProblemFilter>({ kind: "all" });
  const lastVisit = useLastVisit();
  // OP072: a success notice names what happened and clears itself; an error stays until replaced.
  useEffect(() => {
    if (notice?.tone !== "ok") return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showPolicy, setShowPolicy] = useState(false);
  // OP069: blocking asks first, with a reason the blocklist keeps.
  const [blockConfirm, setBlockConfirm] = useState<string | null>(null);
  const [blockReason, setBlockReason] = useState<string>(BLOCK_REASONS[0]!);

  const problems = useQuery({
    queryKey: problemsKey,
    enabled: role === "admin",
    queryFn: ({ signal }) =>
      api<{ problems: Problem[]; counts: Record<string, number> }>("/recovery/problems", { signal }),
    retry: false,
    staleTime: 30_000,
    refetchInterval: 15_000,
  });
  const quarantine = useQuery({
    queryKey: ["recovery", "quarantine", ...scope, role],
    enabled: role === "admin",
    retry: false,
    queryFn: ({ signal }) =>
      api<{
        items: {
          id: string;
          originalPath: string;
          quarantinePath: string;
          sizeBytes: number;
          classification: string;
          reason: string;
          evidence: string[];
          quarantinedAt: string;
          grabId: string | null;
        }[];
      }>("/recovery/quarantine", { signal }),
  });
  const policy = useQuery({
    queryKey: ["recovery", "payload-policy", ...scope, role],
    enabled: role === "admin",
    retry: false,
    queryFn: ({ signal }) => api<PayloadPolicy>("/recovery/payload-policy", { signal }),
  });
  const observe = useObserveMode({ enabled: role === "admin" });
  // Audit W6: fail closed — effectful actions are offered only while Observe is known to be off.
  const planOnly = !observe.mutationsAllowed;
  const observeUnknown = !observe.known;
  const problemSignature = (problem: Problem) => JSON.stringify([problem.fingerprint, problem.resourceRef, problem.representation, problem.lastSeenAt, problem.rehunt]);
  const requireCurrentProblem = (problem: Problem) => {
    if (!currentAdmin()) throw new Error(t("recoveryFlow.reviewRequired"));
    requireLibraryBatchAuthority(qc, scope, true);
    const state = qc.getQueryState<{ problems: Problem[] }>(problemsKey);
    if (state?.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated || Date.now() < state.dataUpdatedAt || Date.now() - state.dataUpdatedAt >= 30_000 ||
        !state.data?.problems.some(row => problemSignature(row) === problemSignature(problem)))
      throw new Error(t("recoveryFlow.reviewRequired"));
  };
  const refreshProblems = () => current() ? qc.invalidateQueries({ queryKey: problemsKey, exact: true }) : Promise.resolve();

  const act = useMutation({
    retry: false,
    mutationFn: async (vars: { action: string; problem: Problem; reason?: string }) => {
      const { action, problem } = vars;
      requireCurrentProblem(problem);
      if (action === "re-hunt") {
        const resourceRef = problem.resourceRef;
        if (!resourceRef || problem.rehunt?.exhausted) throw new Error(t("recoveryFlow.reviewRequired"));
        const operationId = createRequestId();
        qc.setQueryData<RehuntFlows>(flowKey, old => startRehuntFlow(old ?? {}, resourceRef, problem.releaseTitle, false, operationId));
        try {
          const receipt = readRehuntReceipt(await api<unknown>("/recovery/rehunt", {
            method: "POST", body: JSON.stringify({ resourceRef, representation: problem.representation }),
          }), resourceRef);
          if (canSettleFlow()) qc.setQueryData<RehuntFlows>(flowKey, old => settleRehuntFlow(old, resourceRef, operationId, {
            resourceRef, title: problem.releaseTitle, stage: "tracking", jobId: receipt.jobId,
          }));
          return receipt;
        } catch (error) {
          if (canSettleFlow()) qc.setQueryData<RehuntFlows>(flowKey, old => settleRehuntFlow(old, resourceRef, operationId, { resourceRef, title: problem.releaseTitle, stage: "unknown" }));
          throw error;
        }
      }
      if (action === "forgive-release") {
        return api(`/recovery/strikes/${problem.fingerprint}/forgive`, { method: "POST" });
      }
      if (action === "block-release") {
        return api("/recovery/strikes/block", {
          method: "POST",
          body: JSON.stringify({
            releaseTitle: problem.releaseTitle,
            indexerId: problem.indexerId,
            resourceRef: problem.resourceRef,
            reason: vars.reason ?? "blocked from the recovery view",
          }),
        });
      }
      throw new Error(t("residual.unsupported_action_200241"));
    },
    onSuccess: async (_result, vars) => {
      if (!currentAdmin()) return;
      const title = vars.problem.releaseTitle;
      setNotice({
        tone: "ok",
        text:
          vars.action === "re-hunt"
            ? t("recoveryFlow.queued", { title })
            : vars.action === "forgive-release"
              ? t("recoveryList.forgiven", { title })
              : vars.action === "block-release"
                ? t("recoveryList.blockedNotice", { title })
                : t("residual.done_ed2518"),
      });
      setBlockConfirm(null);
      await refreshProblems();
    },
    onError: (e: Error, vars) => {
      if (!currentAdmin()) return;
      setNotice({ tone: "error", text: vars.action === "re-hunt" ? t("recoveryFlow.dispatchUnknown") : e.message });
      void refreshProblems();
    },
  });
  const reset = useMutation({
    retry: false,
    mutationFn: async (problem: Problem) => {
      requireCurrentProblem(problem);
      const resourceRef = problem.resourceRef;
      if (!resourceRef || problem.rehunt?.exhausted !== true) throw new Error(t("recoveryFlow.reviewRequired"));
      const operationId = createRequestId();
      qc.setQueryData<RehuntFlows>(flowKey, old => startRehuntFlow(old ?? {}, resourceRef, problem.releaseTitle, true, operationId));
      try {
        readRehuntResetReceipt(await api<unknown>("/recovery/rehunt/clear", { method: "POST", body: JSON.stringify({ resourceRef }) }), resourceRef);
        if (canSettleFlow()) qc.setQueryData<RehuntFlows>(flowKey, old => settleRehuntFlow(old, resourceRef, operationId, null));
      } catch (error) {
        if (canSettleFlow()) qc.setQueryData<RehuntFlows>(flowKey, old => settleRehuntFlow(old, resourceRef, operationId, { resourceRef, title: problem.releaseTitle, stage: "reset-unknown" }));
        throw error;
      }
    },
    onSuccess: async () => { if (currentAdmin()) { setNotice({ tone: "ok", text: t("recoveryFlow.resetDone") }); await refreshProblems(); } },
    onError: () => { if (currentAdmin()) { setNotice({ tone: "error", text: t("recoveryFlow.resetUnknown") }); void refreshProblems(); } },
  });
  const runAction = (actionId: string, problem: Problem): void => {
    const route = recoveryActionRoute(actionId, problem);
    if (route.kind === "quarantine") {
      document.getElementById("quarantine")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (route.kind === "search") {
      window.location.assign(route.href);
      return;
    }
    if (route.kind === "confirm-block") {
      setBlockReason(BLOCK_REASONS[0]!);
      setBlockConfirm(problem.fingerprint);
      return;
    }
    if (route.kind === "command") act.mutate({ action: actionId, problem });
  };

  const resolveQuarantine = useMutation({
    retry: false,
    mutationFn: (vars: { id: string; decision: "released" | "discarded"; path: string }) => {
      if (!currentAdmin() || !observe.known) throw new Error(t("recoveryFlow.reviewRequired"));
      return api(`/recovery/quarantine/${vars.id}/resolve`, {
        method: "POST",
        body: JSON.stringify({ decision: vars.decision, reason: "operator decision" }),
      });
    },
    onSuccess: async (_result, vars) => {
      if (!currentAdmin()) return;
      setNotice({
        tone: "ok",
        text:
          vars.decision === "released"
            ? t("recoveryList.quarantineReleased", { path: vars.path })
            : t("recoveryList.quarantineRejected", { path: vars.path }),
      });
      await qc.invalidateQueries({ queryKey: ["recovery"] });
    },
    onError: (e: Error) => { if (currentAdmin()) setNotice({ tone: "error", text: e.message }); },
  });

  const counts = problems.isSuccess ? problems.data.counts : {};
  const allProblems = problems.isSuccess ? problems.data.problems : [];
  const shown = arrangeProblems(allProblems, filter, lastVisit);
  const typeCounts = problemTypeCounts(allProblems);
  const meaning = (classification: string) => policy.data?.classifications.find((c) => c.id === classification);
  const toggleFilter = (next: ProblemFilter) =>
    setFilter((current) => (JSON.stringify(current) === JSON.stringify(next) ? { kind: "all" } : next));

  if (role !== "admin") return <p role="status" className="p-5 text-ui text-ink-3">{t("recoveryFlow.adminRequired")}</p>;

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-4 px-5 pb-16 md:px-8">
      <PageHeader
        title={t("recoveryPage.downloadProblems")}
        subtitle={t("recoveryPage.whatIsBrokenWhyAnd")}
        actions={
          <div className="flex gap-2">
            {problems.isSuccess ? (
              <>
                {/* OP077: the header counts filter the list */}
                <Button
                  variant="ghost"
                  className="px-1"
                  aria-pressed={filter.kind === "blocked"}
                  onClick={() => toggleFilter({ kind: "blocked" })}
                >
                  <StateChip tone={(counts.blocked ?? 0) > 0 ? "danger" : "success"}>
                    {t("recoveryPage.blocked", { blocked: counts.blocked ?? 0 })}</StateChip>
                </Button>
                <Button
                  variant="ghost"
                  className="px-1"
                  aria-pressed={filter.kind === "quarantined"}
                  onClick={() => toggleFilter({ kind: "quarantined" })}
                >
                  <StateChip tone={(counts.quarantined ?? 0) > 0 ? "danger" : "success"}>
                    {t("recoveryPage.quarantined", { quarantined: counts.quarantined ?? 0 })}</StateChip>
                </Button>
              </>
            ) : (
              <StateChip tone={problems.isError ? "danger" : "neutral"}>
                {problems.isError ? t("recoveryPage.countsUnavailable") : t("recoveryPage.checking")}
              </StateChip>
            )}
          </div>
        }
      />

      <FailurePatterns scope={scope ?? []} />
      <DomainImportRecovery scope={scope} />

      {observeUnknown && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-panel border border-warning/50 bg-warning/10 px-4 py-3 text-sm text-ink"
        >
          {observe.isError
            ? t("recoveryPage.theRuntimeModeCouldNot")
            : t("recoveryPage.confirmingTheRuntimeModeRe")}
          {observe.isError && (
            <Button variant="secondary" onClick={() => void observe.refetch()}>{t("recoveryPage.retry")}</Button>
          )}
        </div>
      )}

      {planOnly && !observeUnknown && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-panel border border-warning/50 bg-warning/10 px-4 py-3 text-sm text-ink"
        >
          <strong className="font-semibold">{t("recoveryPage.shadowObserveActive")}</strong>{t("recoveryPage.diagnosisStaysAvailableReHunt")}</div>
      )}

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className={`rounded-panel border bg-raised px-4 py-3 text-sm ${notice.tone === "error" ? "border-danger/50 text-danger" : "border-rule-strong text-ink"}`}
        >
          {notice.text}
        </div>
      )}

      {Object.values(flows).length > 0 && <Panel>
        <h2 className="mb-3 text-ui font-semibold">{t("recoveryFlow.trackedTasks")}</h2>
        <ul className="space-y-3">{Object.values(flows).map(flow => <li key={flow.resourceRef} className="min-w-0 rounded-control border border-rule p-3">
          <p className="break-words text-ui font-medium">{flow.title}</p>
          {flow.stage === "tracking" && flow.jobId ? <RehuntJobProgress flow={flow} scope={scope} role={role}
            onTerminal={() => { void refreshProblems(); }}
            onReviewed={() => {
              if (!currentAdmin()) return;
              qc.setQueryData<RehuntFlows>(flowKey, old => {
                if (old?.[flow.resourceRef]?.jobId !== flow.jobId) return old ?? {};
                const next = { ...old }; delete next[flow.resourceRef]; return next;
              });
              void refreshProblems();
            }} /> : <p role="status" className="mt-1 text-meta text-ink-3">{
              flow.stage === "dispatching" || flow.stage === "resetting" ? t("recoveryFlow.dispatching") : t("recoveryFlow.dispatchUnknown")
            }</p>}
          <Link to="/activity" search={{ tab: "attention", entity: flow.resourceRef }} className="mt-2 inline-flex min-h-10 items-center text-meta text-accent underline">{t("recoveryFlow.inspectActivity")}</Link>
        </li>)}</ul>
      </Panel>}

      <Panel title={t("recoveryPage.problems")}>
        {problems.isLoading && <p className="text-sm text-ink-3">{t("recoveryPage.loading")}</p>}
        {problems.isError && (
          <QueryErrorState
            error={problems.error}
            onRetry={() => void problems.refetch()}
            code="RECOVERY_PROBLEMS_UNAVAILABLE"
          />
        )}
        {problems.isSuccess && problems.data.problems.length === 0 && (
          <EmptyState
            title={t("recoveryPage.nothingIsFailing")}
            description={t("recoveryPage.noReleaseCurrentlyHasStrikes")}
          />
        )}
        {typeCounts.length > 1 && (
          // OP076: one chip per problem type, with its count
          <div role="group" aria-label={t("recoveryList.filters")} className="mb-2 flex flex-wrap gap-1.5">
            <Button variant="ghost" aria-pressed={filter.kind === "all"} onClick={() => setFilter({ kind: "all" })}>
              {t("recoveryList.all", { count: allProblems.length })}
            </Button>
            {typeCounts.map((entry) => (
              <Button
                key={entry.type}
                variant="ghost"
                aria-pressed={filter.kind === "type" && filter.type === entry.type}
                onClick={() => toggleFilter({ kind: "type", type: entry.type })}
              >
                {t("recoveryList.typeCount", { type: statusLabel(entry.type), count: entry.count })}
              </Button>
            ))}
          </div>
        )}
        <ul className="divide-y divide-rule">
          {shown.map((p) => (
            <li key={p.fingerprint} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                {isNewSince(p, lastVisit) && <StateChip tone="info">{t("recoveryList.new")}</StateChip>}
                <StateChip tone={TYPE_TONE[p.problemType]}>{p.problemType}</StateChip>
                <span className="min-w-0 flex-1 break-words text-sm text-ink">
                  {p.releaseTitle}
                </span>
                <span className="text-xs text-ink-3">{strikeText(p)}</span>
                {nextAttemptText(p.rehunt) && <span className="text-xs text-ink-3">{nextAttemptText(p.rehunt)}</span>}
                {p.resourceRef && (
                  // OP080: the release's own timeline in Activity
                  <Link
                    to="/activity"
                    search={{ tab: "attention", entity: p.resourceRef }}
                    className="text-xs text-accent hover:underline"
                  >
                    {t("recoveryList.timeline")}
                  </Link>
                )}
                {p.blocked && <StateChip tone="danger">{t("recoveryPage.blocked2")}</StateChip>}
                {p.rehunt?.exhausted && <>
                  <StateChip tone="danger">{t("recoveryPage.recoveryExhausted")}</StateChip>
                  <Button variant="secondary" disabled={role !== "admin" || planOnly || act.isPending || reset.isPending || problems.isFetching || !p.resourceRef || Boolean(p.resourceRef && flows[p.resourceRef])}
                    onClick={async () => {
                      if (await confirmAction(t("recoveryFlow.resetConfirm", { title: p.releaseTitle }), { confirmLabel: t("recoveryFlow.reset") }))
                        if (currentAdmin()) reset.mutate(p);
                    }}>{t("recoveryFlow.reset")}</Button>
                  {p.resourceRef && <a className="inline-flex min-h-10 items-center text-meta text-accent underline" href={`/explorer?resourceRef=${encodeURIComponent(p.resourceRef)}&title=${encodeURIComponent(p.releaseTitle)}`}>{t("recoveryFlow.manualSearch")}</a>}
                </>}
                <Button
                  variant="secondary"
                  onClick={() => setExpanded(expanded === p.fingerprint ? null : p.fingerprint)}
                >
                  {expanded === p.fingerprint ? t("recoveryPage.hide") : t("recoveryPage.details")}
                </Button>
              </div>
              <p className="mt-1 text-xs text-ink-3">{p.explanation}</p>
              {p.rehunt?.exhausted && (
                <p className="mt-1 text-meta text-ink-2">
                  {t("recoveryFlow.exhaustedWayOut", { attempts: p.rehunt.attempts })}
                </p>
              )}

              {expanded === p.fingerprint && (
                <div className="mt-3 flex flex-col gap-3 rounded-control border border-rule p-3 text-xs">
                  <div>
                    <SectionLabel>{t("recoveryPage.latestFailure")}</SectionLabel>
                    <p className="mt-1 whitespace-pre-wrap text-ink-2">
                      {p.latestFailure ?? "—"}
                    </p>
                  </div>
                  {/* OP121: blocked, forgiven, searched again — with time and who */}
                  <ReleaseActionHistory fingerprint={p.fingerprint} resourceRef={p.resourceRef} />

                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-4">
                    <dt className="text-ink-3">{t("recoveryPage.representation")}</dt>
                    <dd className="text-ink-2">{p.representation ?? "—"}</dd>
                    <dt className="text-ink-3">{t("recoveryPage.client")}</dt>
                    <dd className="text-ink-2">{p.clientName ?? "—"}</dd>
                    <dt className="text-ink-3">{t("recoveryPage.firstLastSeen")}</dt>
                    <dd className="text-ink-2">
                      {formatDateTime(p.firstSeenAt)} → {formatDateTime(p.lastSeenAt)}
                    </dd>
                    {p.rehunt && (
                      <>
                        <dt className="text-ink-3">{t("recoveryPage.reHunt")}</dt>
                        <dd className="text-ink-2">
                          {t("recoveryPage.attemptS", { attempts: p.rehunt.attempts, value: p.rehunt.exhausted
                            ? t("residual.stopped_ceiling_reached_c93a25")
                            : p.rehunt.nextAttemptAt
                              ? t("residual.next_value0_a027f9", { value0: formatDateTime(p.rehunt.nextAttemptAt) })
                              : "" })}
                        </dd>
                      </>
                    )}
                  </dl>

                  {p.quarantine.length > 0 && (
                    <div>
                      <SectionLabel>{t("recoveryPage.quarantinedFiles")}</SectionLabel>
                      <ul className="mt-1 space-y-1">
                        {p.quarantine.map((q) => (
                          <li key={q.id} className="rounded-control border border-danger/40 bg-danger/10 p-2">
                            <div className="flex items-center gap-2">
                              <StateChip tone={CLASS_TONE[q.classification] ?? "danger"}>
                                {q.classification}
                              </StateChip>
                              <span className="truncate font-mono text-ink">
                                {q.originalPath}
                              </span>
                            </div>
                            <p className="mt-1 text-ink-2">{q.reason}</p>
                            {q.evidence.length > 0 && (
                              <p className="text-ink-3">{t("recoveryPage.evidence", { evidence: q.evidence.join(" · ") })}</p>
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div>
                    <SectionLabel>{t("recoveryPage.whatYouCanDo")}</SectionLabel>
                    <ul className="mt-1 space-y-2">
                      {p.actions.map((a) => (
                        <li key={a.id} className="flex flex-wrap items-start gap-2">
                          <Button
                            variant={a.id === "re-hunt" ? "primary" : "secondary"}
                            onClick={() => runAction(a.id, p)}
                            disabled={
                              act.isPending || reset.isPending ||
                              (a.effectful && (role !== "admin" || problems.isFetching)) ||
                              (a.effectful && planOnly) ||
                              recoveryActionRoute(a.id, p).kind === "unavailable" ||
                              (a.id === "re-hunt" && (p.rehunt?.exhausted === true || !p.resourceRef || Boolean(p.resourceRef && flows[p.resourceRef])))
                            }
                            title={
                              a.effectful && planOnly
                                ? observeUnknown
                                  ? t("recoveryPage.runtimeModeNotConfirmedThis")
                                  : t("recoveryPage.shadowObserveIsActiveThis")
                                : undefined
                            }
                          >
                            {a.label}
                          </Button>
                          <span className="pt-1 text-ink-3">{a.rationale}</span>
                          {a.id === "block-release" && blockConfirm === p.fingerprint && (
                            <div className="flex w-full flex-wrap items-center gap-2 rounded-control border border-rule bg-raised p-2">
                              <span className="text-ink-2">{t("recoveryPage.blockConfirm")}</span>
                              <SelectInput
                                aria-label={t("recoveryPage.blockReason")}
                                value={blockReason}
                                onChange={(event) => setBlockReason(event.target.value)}
                              >
                                {BLOCK_REASONS.map((key) => (
                                  <option key={key} value={key}>
                                    {t(key)}
                                  </option>
                                ))}
                              </SelectInput>
                              <Button
                                variant="danger"
                                disabled={act.isPending || reset.isPending || planOnly || role !== "admin" || problems.isFetching}
                                onClick={() =>
                                  act.mutate({
                                    action: "block-release",
                                    problem: p,
                                    reason: t(blockReason as (typeof BLOCK_REASONS)[number]),
                                  })
                                }
                              >
                                {t("recoveryPage.blockConfirmYes")}
                              </Button>
                              <Button variant="ghost" onClick={() => setBlockConfirm(null)}>
                                {t("recoveryPage.blockConfirmNo")}
                              </Button>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>

                  {/* OP082: one search that also accepts a lower quality; the profile stays as it is */}
                  <QualityRelaxation
                    resourceRef={p.resourceRef}
                    representation={p.representation}
                    scope={[...scope, role]}
                    allowed={role === "admin" && !planOnly}
                    onQueued={(text) => setNotice({ text, tone: "ok" })}
                  />

                  {/* OP081: identifiers for support and debugging sit below the reason and the actions */}
                  <details>
                    <summary className="cursor-pointer text-ink-3 hover:text-ink">{t("recoveryPage.technical")}</summary>
                    <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-4">
                      <dt className="text-ink-3">{t("recoveryPage.entity")}</dt>
                      <dd className="truncate text-ink-2">{p.resourceRef ?? "—"}</dd>
                      <dt className="text-ink-3">{t("recoveryPage.indexer")}</dt>
                      <dd className="truncate text-ink-2">{p.indexerId ?? "—"}</dd>
                      <dt className="text-ink-3">{t("recoveryPage.fingerprint")}</dt>
                      <dd className="truncate font-mono text-ink-3">{p.fingerprint.slice(0, 16)}</dd>
                    </dl>
                  </details>
                </div>
              )}
            </li>
          ))}
        </ul>
      </Panel>

      <div id="quarantine" className="scroll-mt-24" />
      <Panel title={t("recoveryPage.quarantine")}>
        {quarantine.isPending ? (
          <p className="text-sm text-ink-3">{t("recoveryPage.loading")}</p>
        ) : quarantine.isError ? (
          <QueryErrorState
            error={quarantine.error}
            onRetry={() => void quarantine.refetch()}
            code="QUARANTINE_UNAVAILABLE"
          />
        ) : quarantine.data.items.length === 0 ? (
          <EmptyState
            title={t("recoveryPage.quarantineIsEmpty")}
            description={t("recoveryPage.noPayloadHasBeenContained")}
          />
        ) : (
          <ul className="divide-y divide-rule">
            {quarantine.data.items.map((q) => (
              <li key={q.id} className="flex flex-wrap items-center gap-2 py-2 text-xs">
                <StateChip tone={CLASS_TONE[q.classification] ?? "danger"}>
                  {q.classification}
                </StateChip>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-ink">{q.originalPath}</p>
                  {meaning(q.classification) && (
                    // OP084: the classification says what it means and whether it can be imported
                    <p className="text-ink-2">
                      {meaning(q.classification)!.meaning} ·{" "}
                      {meaning(q.classification)!.importable ? t("recoveryList.importable") : t("recoveryList.notImportable")}
                    </p>
                  )}
                  <p className="text-ink-3">{q.reason}</p>
                  {quarantineAge(q.quarantinedAt) && (
                    <p className={quarantineAge(q.quarantinedAt)!.old ? "text-warning" : "text-ink-3"}>
                      {quarantineAge(q.quarantinedAt)!.text}
                    </p>
                  )}
                  <p className="truncate text-ink-3">{t("recoveryPage.containedAt", { quarantinePath: q.quarantinePath, bytes: bytes(q.sizeBytes), formatDateTime: formatDateTime(q.quarantinedAt) })}
                  </p>
                  {/* OP083: look at what it holds before releasing */}
                  <QuarantineContents id={q.id} name={q.originalPath} />
                </div>
                {/* OP068: two real choices, each saying what happens to the file. */}
                <div className="grid w-full gap-1.5 sm:w-auto sm:max-w-sm">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      onClick={() => resolveQuarantine.mutate({ id: q.id, decision: "released", path: q.originalPath })}
                      disabled={role !== "admin" || resolveQuarantine.isPending || observeUnknown}
                    >{t("recoveryPage.quarantineRelease")}</Button>
                    <Button
                      variant="secondary"
                      onClick={() => resolveQuarantine.mutate({ id: q.id, decision: "discarded", path: q.originalPath })}
                      disabled={role !== "admin" || resolveQuarantine.isPending || observeUnknown}
                    >{t("recoveryPage.quarantineReject")}</Button>
                  </div>
                  <p className="text-ink-3">{t("recoveryPage.quarantineReleaseHint")}</p>
                  <p className="text-ink-3">{t("recoveryPage.quarantineRejectHint")}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-ink-3">{t("recoveryPage.recordingADecisionNeverDeletes")}</p>
        {/* OP122: a decision can be taken back until the download is imported */}
        <QuarantineDecisions isAdmin={role === "admin"} />
      </Panel>

      <Panel title={t("recoveryPage.payloadPolicy")}>
        <button
          type="button"
          className="text-sm text-accent underline hover:opacity-90"
          aria-expanded={showPolicy}
          onClick={() => setShowPolicy((v) => !v)}
        >
          {showPolicy ? t("recoveryPage.hide") : t("recoveryPage.howPayloadsAreClassified")}
        </button>
        {showPolicy && policy.isPending && <p className="mt-3 text-sm text-ink-3">{t("recoveryPage.loading")}</p>}
        {showPolicy && policy.isError && (
          <QueryErrorState
            error={policy.error}
            onRetry={() => void policy.refetch()}
            code="PAYLOAD_POLICY_UNAVAILABLE"
          />
        )}
        {showPolicy && policy.data && (
          <div className="mt-3 flex flex-col gap-3 text-xs">
            <p className="rounded-control border border-rule-strong bg-raised p-2 text-ink-2">
              {policy.data.disclaimer}
            </p>
            <ul className="space-y-2">
              {policy.data.classifications.map((c) => (
                <li key={c.id} className="flex items-start gap-2">
                  <StateChip tone={CLASS_TONE[c.id] ?? "neutral"}>{c.id}</StateChip>
                  <div>
                    <p className="text-ink-2">{c.meaning}</p>
                    <p className="text-ink-3">
                      e.g. {c.example} — {c.importable ? t("recoveryPage.importable") : t("recoveryPage.notImportable")}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
            <p className="text-warning">{policy.data.failClosed}</p>
          </div>
        )}
      </Panel>
    </div>
  );
}

/** Task state and positive dispatch evidence are separate; neither proves an import. */
function RehuntJobProgress({ flow, scope, role, onTerminal, onReviewed }: {
  flow: RehuntTracking; scope: readonly [string, boolean]; role: string;
  onTerminal: () => void; onReviewed: () => void;
}) {
  const qc = useQueryClient();
  const alive = useRef(true);
  const notified = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const key = ["recovery-rehunt-job", flow.resourceRef, flow.jobId, ...scope, role];
  const job = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => readRehuntJob(await api<unknown>(`/jobs/${encodeURIComponent(flow.jobId!)}`, { signal }), flow.jobId!, flow.resourceRef),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: query => query.state.status === "error" || rehuntJobTerminal(query.state.data?.status ?? "") ? false : 2000,
  });
  const current = job.isSuccess && !job.isFetching ? job.data : null;
  const outcomeKey = ["recovery-rehunt-outcome", flow.resourceRef, flow.jobId, ...scope, role];
  const outcome = useQuery({
    queryKey: outcomeKey,
    enabled: current !== null && rehuntJobTerminal(current.status),
    queryFn: async ({ signal }) => readRehuntOutcome(await api<unknown>(
      `/recovery/rehunt/jobs/${encodeURIComponent(flow.jobId!)}/outcome?resourceRef=${encodeURIComponent(flow.resourceRef)}`, { signal }
    ), flow.jobId!, flow.resourceRef),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    // A changed task state needs an explicit refresh; never recurse between status endpoints.
    refetchInterval: query => query.state.status === "success" && query.state.data?.outcome === "pending" &&
      query.state.data.jobStatus === current?.status ? 2000 : false,
  });
  useEffect(() => {
    if (current && rehuntJobTerminal(current.status) && !notified.current) { notified.current = true; onTerminal(); }
  }, [current, onTerminal]);
  if (job.isError) return <QueryErrorState error={job.error} onRetry={() => void job.refetch()} code="RECOVERY_TASK_STATUS" />;
  if (!current) return <p role="status" className="mt-1 text-meta text-ink-3">{t("recoveryFlow.checkingTask")}</p>;
  const terminal = rehuntJobTerminal(current.status);
  const evidence = terminal && outcome.isSuccess && !outcome.isFetching ? outcome.data : null;
  const confirmedTerminal = evidence !== null && evidence.jobStatus === current.status && evidence.outcome !== "pending";
  const refreshOutcome = () => { void Promise.all([job.refetch(), outcome.refetch()]); };
  return <div className="mt-2 space-y-2">
    {(!terminal || confirmedTerminal) && <p role="status" className="text-meta text-ink-2">{
        current.status === "succeeded" ? t("recoveryFlow.taskCompleted") :
          current.status === "failed" ? t("recoveryFlow.taskFailed") :
            current.status === "cancelled" ? t("recoveryFlow.taskCancelled") :
              current.status === "running" ? t("recoveryFlow.taskRunning") : t("recoveryFlow.taskQueued")
      }</p>}
    {terminal && (outcome.isError ? <QueryErrorState error={outcome.error} onRetry={refreshOutcome} code="RECOVERY_SEARCH_OUTCOME" />
      : !evidence ? <p role="status" className="text-meta text-ink-3">{t("recoveryFlow.outcomeLoading")}</p>
        : !confirmedTerminal ? <div className="space-y-2">
          <p role="status" className="text-meta text-ink-3">{t("recoveryFlow.outcomeStateChanged")}</p>
          <Button variant="secondary" disabled={job.isFetching || outcome.isFetching} onClick={refreshOutcome}>{t("recoveryFlow.refreshOutcome")}</Button>
        </div> : <p role="status" className="text-meta text-ink-2">{
          evidence.outcome === "sent" ? t("recoveryFlow.outcomeSent", { count: evidence.sentCount }) :
            evidence.outcome === "no_results" ? t("recoveryFlow.outcomeNoResults") :
              evidence.outcome === "suppressed" ? t("recoveryFlow.outcomeSuppressed") : t("recoveryFlow.outcomeUnconfirmed")
        }</p>)}
    {current.phase && <p className="break-words text-meta text-ink-3">{current.phase}</p>}
    {current.error?.message && <p role="alert" className="break-words text-meta text-danger">{current.error.message}</p>}
    {confirmedTerminal && role === "admin" && <Button variant="ghost" onClick={async () => {
      if (!(await confirmAction(t("recoveryFlow.reviewConfirm"), { confirmLabel: t("recoveryFlow.reviewed") }))) return;
      if (!alive.current || !isCurrentLibraryAdmin(qc, scope)) return;
      const state = qc.getQueryState(key);
      if (state?.status !== "success" || state.fetchStatus !== "idle") return;
      const latest = readRehuntJob(state.data, flow.jobId!, flow.resourceRef);
      const evidenceState = qc.getQueryState(outcomeKey);
      if (evidenceState?.status !== "success" || evidenceState.fetchStatus !== "idle") return;
      const latestEvidence = readRehuntOutcome(evidenceState.data, flow.jobId!, flow.resourceRef);
      if (rehuntJobTerminal(latest.status) && latestEvidence.jobStatus === latest.status && latestEvidence.outcome !== "pending") onReviewed();
    }}>{t("recoveryFlow.reviewed")}</Button>}
  </div>;
}
