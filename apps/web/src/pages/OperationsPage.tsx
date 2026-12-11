import { ObserveIntentList } from "../components/ObserveIntents.js";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { attentionArrivalHash, flashTarget } from "../lib/flash-target.js";
import type { AttentionIncident } from "@mediarr/contracts";
import { AttentionIncidentActions } from "../components/AttentionIncidentActions.js";
import { attentionParams, readAttentionPage, type AttentionSearch, type AttentionState, type AttentionSeverity } from "../lib/attention-inbox.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import type { SessionResponse } from "@mediarr/contracts";
import { useObserveMode } from "../lib/observe-mode.js";
import { classifyUndoResponse } from "../lib/operations-recovery.js";
import { formatDateTime } from "../lib/format.js";
import { api } from "../lib/api.js";
import { OperationalAnalytics } from "../components/OperationalAnalytics.js";
import { OperationsAssistant } from "../components/OperationsAssistant.js";
import {
  IncidentExplanation,
} from "../components/IncidentExplanation.js";
import {
  Button,
  LedgerRow,
  PageHeader,
  SectionLabel,
  StateChip,
  ExactTime,
  SelectInput,
  type StateTone,
} from "../components/ui/index.js";
import { t } from "../i18n/messages.js";
import { ConfigurationRestorePoints } from "../components/ConfigurationRestorePoints.js";
import { SettingsHistory } from "../components/SettingsHistory.js";
import { ConfigDrafts } from "../components/ConfigDrafts.js";
import { AutomationSettings } from "../components/AutomationSettings.js";
import { UndoAtAction } from "../components/UndoAtAction.js";
import { modeChangeReceipt, type UndoReceipt } from "../lib/undo-at-action.js";
import { diagnosisCopy } from "../lib/operator-copy.js";

type Mode = "normal" | "paused" | "maintenance" | "safe" | "drain";
interface ModeSemantics {
  mode: Mode;
  allowsNewAcquisition: boolean;
  allowsBackground: boolean;
  allowsDestructive: boolean;
  allowsNewWork: boolean;
  impact: string[];
}
interface Diagnosis {
  id: string;
  problem: string;
  likelyCause: string;
  impact: string;
  dataSafety: string;
  recommended: string;
  repair?: { label: string; risk: string };
}
interface UndoItem {
  key: string;
  kind: "config-change" | "recycle-item";
  id: string;
  title: string;
  detail: string;
  createdAt: string;
  state: string;
  reversible: boolean;
  reason: string;
  version?: number;
}
const SEV_TONE: Record<AttentionIncident["severity"], StateTone> = {
  critical: "danger",
  warning: "warning",
  info: "info",
};
const MODES: Mode[] = ["normal", "paused", "maintenance", "safe", "drain"];
const modeLabel = (mode: Mode) => t(`ux.mode.${mode}`);
const modeDescription = (mode: Mode) => t(`ux.mode.${mode}.description`);

/** Unified Operations Layer (M35/R1): modes, Attention, Health Coach, and reversible-action recovery. */
export function OperationsPage() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return <p role="status">{t("common.loading")}</p>;
  return <OperationsContent key={JSON.stringify([...scope, session.data?.user.role])} scope={scope} />;
}
function OperationsContent({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const filters = useSearch({ from: "/operations" }) as AttentionSearch, navigate = useNavigate();
  const attentionState = filters.attentionState ?? "open", attentionSeverity = filters.attentionSeverity, attentionOffset = filters.attentionOffset ?? 0;
  const session = useSession();
  const attentionKey = ["ops-attention", attentionState, attentionSeverity, attentionOffset, ...scope, session.data?.user.role];
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode();
  const currentRead = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === session.data?.user.role;
  const currentAdmin = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === "admin";
  const mode = useQuery({
    queryKey: ["ops-mode"],
    queryFn: ({ signal }) => api<{ semantics: ModeSemantics }>("/operations/mode", { signal }),
    staleTime: 30_000,
    refetchInterval: 10000,
  });
  const attention = useQuery({
    queryKey: attentionKey, staleTime: 30_000, retry: false,
    queryFn: async ({ signal }) => {
      if (!currentRead()) throw new Error(t("attentionFlow.invalidEvidence"));
      const page = readAttentionPage(await api<unknown>(`/operations/attention?${attentionParams(attentionState, attentionSeverity, attentionOffset, 25)}`, { signal }), attentionState, attentionSeverity, attentionOffset, 25);
      if (!currentRead()) throw new Error(t("attentionFlow.invalidEvidence"));
      return page;
    }, refetchInterval: 8000,
  });
  const refreshAttention = async (id: string) => {
    if (!currentRead()) return undefined;
    const result = await attention.refetch();
    return currentRead() && result.isSuccess ? result.data.incidents.find(incident => incident.id === id) : undefined;
  };
  const changeAttention = (patch: AttentionSearch) => {
    void navigate({ to: "/operations", search: { ...filters, ...patch }, hash: "attention" });
  };
  const health = useQuery({
    queryKey: ["ops-health", ...scope],
    enabled: isAdmin,
    queryFn: ({ signal }) => api<{ diagnoses: Diagnosis[] }>("/operations/health", { signal }),
  });
  const undo = useQuery({
    queryKey: ["ops-undo", ...scope],
    enabled: isAdmin,
    staleTime: 30_000,
    queryFn: ({ signal }) => api<{ items: UndoItem[] }>("/operations/undo?limit=50", { signal }),
    refetchInterval: 10000,
  });

  const undoData = isAdmin && !undo.isError ? undo.data : undefined;
  const attentionData = !attention.isError ? attention.data : undefined;
  // SN087: a notification link (#attention-<id>) scrolls to its incident, which lights up once
  const flashedArrival = useRef<string | null>(null);
  useEffect(() => {
    const arrivalHash = attentionArrivalHash(window.location.hash);
    if (!arrivalHash || !attention.isSuccess || flashedArrival.current === arrivalHash) return;
    flashedArrival.current = arrivalHash;
    flashTarget(arrivalHash);
  }, [attention.isSuccess, attention.dataUpdatedAt]);
  const healthData = isAdmin && !health.isError ? health.data : undefined;
  const canUndo = isAdmin && observe.mutationsAllowed && undo.isSuccess && !undo.isStale;

  const [pending, setPending] = useState<Mode | null>(null);
  const [modeChooserOpen, setModeChooserOpen] = useState(false);
  const [modeUndo, setModeUndo] = useState<UndoReceipt | null>(null);
  const setMode = useMutation({
    mutationFn: (m: Mode) =>
      api<unknown>("/operations/mode", { method: "PUT", body: JSON.stringify({ mode: m }) }),
    onSuccess: (response, m) => {
      // OP120: the change can be undone right here for a short while.
      setModeUndo(modeChangeReceipt(response, t("undoAtAction.modeChanged", { mode: modeLabel(m) }), Date.now()));
      setPending(null);
      setModeChooserOpen(false);
      qc.invalidateQueries({ queryKey: ["ops-mode"] });
      qc.invalidateQueries({ queryKey: ["ops-undo"] });
    },
  });
  const [selectedUndo, setSelectedUndo] = useState<string[]>([]);
  const [confirmedSelection, setConfirmedSelection] = useState<string | null>(null);
  const selectedUndoItems = useMemo(
    () =>
      (undoData?.items ?? []).filter((item) => item.reversible && selectedUndo.includes(item.key)),
    [selectedUndo, undoData]
  );
  const undoSignature = JSON.stringify(selectedUndoItems.map(item => [item.key, item.version]));
  const confirmUndo = canUndo && confirmedSelection === undoSignature;
  useEffect(() => {
    const eligible = new Set(undoData?.items.filter(item => item.reversible).map(item => item.key));
    setSelectedUndo(previous => {
      const next = previous.filter(key => eligible.has(key));
      return next.length === previous.length ? previous : next;
    });
  }, [undo.dataUpdatedAt]);
  const runUndo = useMutation({
    retry: false,
    mutationFn: async (items: UndoItem[]) => {
      const response = await api<unknown>("/operations/undo", {
        method: "POST",
        body: JSON.stringify({ items: items.map(item => ({ kind: item.kind, id: item.id })) }),
      });
      return { ...classifyUndoResponse(response, items), titles: Object.fromEntries(items.map(item => [`${item.kind}:${item.id}`, item.title])) };
    },
    onSuccess: result => {
      if (!currentAdmin()) return;
      setSelectedUndo(result.known ? result.retryKeys : []);
      setConfirmedSelection(null);
    },
    onError: () => {
      if (!currentAdmin()) return;
      setSelectedUndo([]); setConfirmedSelection(null);
    },
    onSettled: () => currentAdmin() ? Promise.all([
      qc.invalidateQueries({ queryKey: ["ops-undo", ...scope], exact: true }),
      qc.invalidateQueries({ queryKey: ["ops-mode"] }),
    ]) : undefined,
  });

  const current = mode.isSuccess && !mode.isStale && MODES.includes(mode.data?.semantics?.mode) ? mode.data.semantics : undefined;
  const preview = useQuery({
    queryKey: ["ops-mode-preview", pending],
    queryFn: ({ signal }) => api<{ impact: string[] }>(`/operations/mode/preview?mode=${pending}`, { signal }),
    enabled: pending != null && isAdmin && Boolean(current),
  });

  const toggleUndo = (key: string): void => {
    setSelectedUndo((currentSelection) =>
      currentSelection.includes(key)
        ? currentSelection.filter((candidate) => candidate !== key)
        : [...currentSelection, key]
    );
    setConfirmedSelection(null);
  };

  return (
    <div id="operations" className="mx-auto max-w-5xl scroll-mt-6 px-4 pb-12">
      <div className="mb-6">
        <PageHeader
          eyebrow={t("operationsPage.controlPlane")}
          title={t("operationsPage.operations")}
          subtitle={t("operationsPage.whatRequiresAttentionWhyAnd")}
          actions={
            current ? (
              <StateChip tone={current.mode === "normal" ? "success" : "warning"}>
                {modeLabel(current.mode)}
              </StateChip>
            ) : undefined
          }
        />
      </div>

      {!isAdmin && session.isSuccess && (
        <p className="mb-4 text-sm text-ink-2">{t("operationsPage.administratorAccessIsRequiredTo")}</p>
      )}
      {[
        { name: t("operationsPage.runtimeMode"), query: mode },
        { name: t("operationsPage.attention"), query: attention },
        ...(isAdmin ? [{ name: t("operationsPage.healthCoach"), query: health },
        { name: t("residual.recovery_history_23f8e0"), query: undo }] : []),
      ].map(({ name, query }) =>
        query.isError ? (
          <p key={name} role="alert" className="mb-3 text-sm text-danger">
            {t("operationsPage.couldNotBeLoaded", { name })}
            <Button onClick={() => void query.refetch()}>{t("operationsPage.retry", { toLowerCase: name.toLowerCase() })}</Button>
          </p>
        ) : query.isPending ? (
          <p key={name} role="status" className="text-sm text-ink-2">{t("operationsPage.loading", { toLowerCase: name.toLowerCase() })}</p>
        ) : null
      )}
      {setMode.error && (
        <p role="alert" className="mb-4 text-sm text-danger">
          {setMode.error.message}
        </p>
      )}
      <p role="status" className="mb-3 rounded-control border border-rule p-3 text-ui">
        {observe.known ? observe.observing ? t("opsWorkflow.observeOn") : t("opsWorkflow.observeOff") : t("opsWorkflow.observeUnknown")}
      </p>
      <SectionLabel>{t("operationsPage.runtimeMode")}</SectionLabel>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-body font-medium">{current ? modeLabel(current.mode) : "—"}</p>
          <UndoAtAction receipt={modeUndo} onSettled={() => setModeUndo(null)} />
          {current && <p className="text-ui text-ink-3">{observe.observing ? t("opsWorkflow.observeOverrides") : modeDescription(current.mode)}</p>}
        </div>
        <Button
          aria-expanded={modeChooserOpen}
          onClick={() => {
            setModeChooserOpen((value) => !value);
            setPending(null);
          }}
          disabled={!isAdmin || !current}
        >
          {modeChooserOpen ? t("operationsPage.cancel") : t("ux.mode.change")}
        </Button>
      </div>
      {modeChooserOpen && (
        <div className="mb-3 grid gap-2 sm:grid-cols-2" role="group" aria-label={t("operationsPage.runtimeMode")}>
          {MODES.filter((m) => m !== current?.mode).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={pending === m}
              onClick={() => setPending(m)}
              disabled={setMode.isPending || !isAdmin || !current}
              className={`rounded-panel border p-3 text-left hover:bg-interactive focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info ${pending === m ? "border-accent" : "border-rule"}`}
            >
              <span className="block text-ui font-medium">{modeLabel(m)}</span>
              <span className="mt-0.5 block text-meta text-ink-3">{modeDescription(m)}</span>
            </button>
          ))}
        </div>
      )}
      {pending && pending !== current?.mode && (
        <div
          className="mb-4 rounded-control border border-warning/40 bg-warning/5 p-3 text-ui"
          role="region"
          aria-label={t("operationsPage.confirmMode", { pending: modeLabel(pending) })}
        >
          <p className="mb-2 font-medium">{t("operationsPage.enteringMode", { pending: modeLabel(pending) })}</p>
          {preview.isPending && <p role="status">{t("operationsPage.loadingTheEffectOfThis")}</p>}
          {preview.isError && (
            <p role="alert" className="text-danger">{t("operationsPage.modeImpactCouldNotBe")}
              <Button onClick={() => void preview.refetch()}>{t("operationsPage.retryPreview")}</Button>
            </p>
          )}
          <ul className="mb-3 list-disc pl-5 text-ink-2">
            {(preview.isError ? [] : preview.data?.impact ?? []).map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button
              variant="primary"
              onClick={() => setMode.mutate(pending)}
              disabled={
                setMode.isPending ||
                !isAdmin ||
                !current ||
                !preview.data ||
                preview.isError ||
                preview.isFetching
              }
            >{t("operationsPage.confirm", { pending: modeLabel(pending) })}
            </Button>
            <Button onClick={() => setPending(null)}>{t("operationsPage.cancel")}</Button>
          </div>
        </div>
      )}

      {isAdmin && <section aria-label={t("operationsPage.recentReversibleActions")} >
      <SectionLabel
        trailing={selectedUndoItems.length ? t("operationsPage.selected", { length: selectedUndoItems.length }) : ""}
      >{t("operationsPage.recentReversibleActions")}</SectionLabel>
      <p className="mb-3 text-meta text-ink-3">{t("operationsPage.onlyActionsWithAVerified")}</p>
      {undoData?.items.length === 0 && (
        <p className="mb-6 text-ui text-ink-3">{t("operationsPage.noRecentRecoveryHistory")}</p>
      )}
      {undoData?.items.map((item) => (
        <LedgerRow
          key={item.key}
          state={
            <StateChip
              tone={
                item.reversible
                  ? "success"
                  : item.state === "rolled-back" || item.state === "restored"
                    ? "neutral"
                    : "warning"
              }
            >
              {item.reversible ? t("operationsPage.reversible") : item.state}
            </StateChip>
          }
          metrics={formatDateTime(item.createdAt)}
        >
          <div className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={selectedUndo.includes(item.key)}
              disabled={!canUndo || !item.reversible || runUndo.isPending}
              onChange={() => toggleUndo(item.key)}
              aria-label={t("operationsPage.selectForUndo", { title: item.title })}
              className="mt-1"
            />
            <div className="min-w-0 flex-1">
              <div className="text-ink">{item.title}</div>
              <div className="truncate text-meta text-ink-3">{item.detail}</div>
              <div
                className={`mt-1 text-meta ${item.reversible ? "text-ink-2" : "text-warning"}`}
              >
                {item.reason}
              </div>
            </div>
          </div>
        </LedgerRow>
      ))}
      {selectedUndoItems.length > 0 && !confirmUndo && (
        <div className="mb-4 mt-3">
          <Button
            variant="primary"
            onClick={() => setConfirmedSelection(undoSignature)}
            disabled={runUndo.isPending || !canUndo}
          >{t("operationsPage.undoSelected", { length: selectedUndoItems.length })}</Button>
        </div>
      )}
      {confirmUndo && selectedUndoItems.length > 0 && (
        <div
          className="mb-5 mt-3 rounded-control border border-warning/40 bg-warning/5 p-3 text-ui"
          role="region"
          aria-label={t("operationsPage.confirmUndo")}
        >
          <p className="font-medium text-ink">{t("operationsPage.undoSelectedActionS", { length: selectedUndoItems.length })}</p>
          <p className="mb-3 mt-1 text-ink-2">{t("operationsPage.eachRecoveryIsCheckedAgain")}</p>
          <div className="flex gap-2">
            <Button
              variant="primary"
              onClick={() => runUndo.mutate(selectedUndoItems)}
              disabled={runUndo.isPending || !canUndo}
            >{t("operationsPage.confirmUndo")}</Button>
            <Button onClick={() => setConfirmedSelection(null)} disabled={runUndo.isPending || !canUndo}>{t("operationsPage.cancel")}</Button>
          </div>
        </div>
      )}
      {runUndo.data?.known && (
        <div className="mb-6 text-meta text-ink-2" role="status" aria-live="polite">
          <p>{t("operationsPage.undoFinishedSucceededFailed", { succeeded: runUndo.data.succeeded, failed: runUndo.data.failed })}</p>
          {runUndo.data.results.map(result => (
            <p key={`${result.kind}:${result.id}`} className={result.ok ? "mt-1 text-ink-2" : "mt-1 text-warning"}>
              {runUndo.data.titles[`${result.kind}:${result.id}`] ?? result.id} · {result.message}
            </p>
          ))}
          {runUndo.data.failed > 0 && <p>{t("opsWorkflow.undoRetry")}</p>}
        </div>
      )}
      {(runUndo.isError || (runUndo.isSuccess && !runUndo.data.known)) && (
        <div className="mb-6 text-meta text-danger" role="alert">
          <p>{t("opsWorkflow.undoUnknown")}</p>
          <Button onClick={() => void undo.refetch()} disabled={undo.isFetching}>{t("opsWorkflow.refreshHistory")}</Button>
        </div>
      )}
      </section>}

      <AutomationSettings scope={scope} isAdmin={isAdmin} mutationsAllowed={observe.mutationsAllowed} />

      <ConfigDrafts observe={observe.known ? observe.observing : undefined} />
      <ObserveIntentList />

      <SettingsHistory />
      <ConfigurationRestorePoints />

      <div id="attention" className="scroll-mt-6" />
      <SectionLabel>{t("operationsPage.attention")}</SectionLabel>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <label className="text-meta">{t("attentionFlow.filterState")}<SelectInput value={attentionState} onChange={event => changeAttention({ attentionState: event.target.value as AttentionState, attentionOffset: undefined })}>
          {(["open", "snoozed", "resolved"] as const).map(state => <option key={state} value={state}>{t(`attentionFlow.state.${state}`)}</option>)}
        </SelectInput></label>
        <label className="text-meta">{t("attentionFlow.filterSeverity")}<SelectInput value={attentionSeverity ?? ""} onChange={event => changeAttention({ attentionSeverity: (event.target.value || undefined) as AttentionSeverity | undefined, attentionOffset: undefined })}>
          <option value="">{t("attentionFlow.allSeverities")}</option>
          {(["critical", "warning", "info"] as const).map(severity => <option key={severity} value={severity}>{t(`attentionFlow.severity.${severity}`)}</option>)}
        </SelectInput></label>
        <Button variant="ghost" disabled={attention.isFetching} onClick={() => void attention.refetch()}>{t("attentionFlow.refreshList")}</Button>
      </div>
      {attentionData && <p className="mb-3 text-meta text-ink-3">{t("attentionFlow.counts", { open: attentionData.counts.open, snoozed: attentionData.counts.snoozed, resolved: attentionData.counts.resolved })}</p>}
      {attentionData?.incidents.length === 0 && <p className="mb-6 text-ui text-ink-3">{t("attentionFlow.emptyFilter")}</p>}
      {attentionData?.incidents.map(incident => (
        <LedgerRow key={incident.id} state={<StateChip tone={SEV_TONE[incident.severity]}>{t(`attentionFlow.severity.${incident.severity}`)}</StateChip>} metrics={incident.occurrences > 1 ? `x${incident.occurrences}` : ""}>
          <div id={`attention-${incident.id}`} className="min-w-0 scroll-mt-6 space-y-2">
            <p className="break-words font-medium text-ink">{incident.title}</p>
            {incident.detail && <p className="break-words text-meta text-ink-3">{incident.detail.split("\n")[0]}</p>}
            <p className="text-meta">{t(`attentionFlow.state.${incident.state}`)}{incident.resolved_at && <> - {t("attentionFlow.resolvedAt")} <ExactTime at={incident.resolved_at}>{formatDateTime(incident.resolved_at)}</ExactTime></>}{incident.state === "snoozed" && incident.snoozed_until && <> - {t("attentionFlow.snoozedUntil")} <ExactTime at={incident.snoozed_until}>{formatDateTime(incident.snoozed_until)}</ExactTime></>}</p>
            <AttentionIncidentActions incident={incident} queryKey={attentionKey} refresh={() => refreshAttention(incident.id)} />
            <IncidentExplanation explanation={incident.explanation} title={incident.title} />
          </div>
        </LedgerRow>
      ))}
      {attentionData?.pagination.hasMore && attentionOffset >= 1_000_000 && <p className="text-meta">{t("attentionFlow.boundedHistory")}</p>}
      {attentionData && <div className="my-4 flex flex-wrap items-center gap-3 text-meta">
        <p>{t("attentionFlow.page", { shown: attentionData.incidents.length, total: attentionData.pagination.total, offset: attentionData.pagination.offset })}</p>
        <Button variant="ghost" disabled={attention.isFetching || attentionOffset === 0} onClick={() => changeAttention({ attentionOffset: Math.max(0, attentionOffset - 25) })}>{t("attentionFlow.previous")}</Button>
        <Button variant="ghost" disabled={attention.isFetching || !attentionData.pagination.hasMore || attentionOffset >= 1_000_000} onClick={() => changeAttention({ attentionOffset: Math.min(1_000_000, attentionOffset + 25) })}>{t("attentionFlow.next")}</Button>
      </div>}

      {healthData && healthData.diagnoses.length > 0 && (
        <>
          <SectionLabel>{t("operationsPage.healthCoach")}</SectionLabel>
          {healthData.diagnoses.map(diagnosisCopy).map((d) => (
            <div key={d.id} className="mb-3 rounded-control border border-rule p-3 text-ui">
              <p className="font-medium text-ink">{d.problem}</p>
              <dl className="mt-1 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
                <div>
                  <dt className="inline text-ink-3">{t("operationsPage.likelyCause")}</dt>
                  <dd className="inline text-ink-2">{d.likelyCause}</dd>
                </div>
                <div>
                  <dt className="inline text-ink-3">{t("operationsPage.impact")}</dt>
                  <dd className="inline text-ink-2">{d.impact}</dd>
                </div>
                <div>
                  <dt className="inline text-ink-3">{t("operationsPage.dataSafety")}</dt>
                  <dd className="inline text-success">{d.dataSafety}</dd>
                </div>
                <div>
                  <dt className="inline text-ink-3">{t("operationsPage.recommended")}</dt>
                  <dd className="inline text-ink-2">{d.recommended}</dd>
                </div>
              </dl>
            </div>
          ))}
        </>
      )}
      <OperationalAnalytics />
      {isAdmin && <OperationsAssistant />}
    </div>
  );
}
