import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { AttentionIncident, AttentionPage, AttentionActionReceipt } from "@mediarr/contracts";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { OBSERVE_QUERY_KEY, RUNTIME_STATE_STALE_MS, useObserveMode, type ObserveState } from "../lib/observe-mode.js";
import { createRequestId } from "../lib/request-id.js";
import { attentionInternalHref, canReviewDelugeRejection, readAttentionReceipt, sameAttentionReview, settleAttentionFlow, type AttentionFlow as Flow } from "../lib/attention-inbox.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

type Action = "retest" | "resolve" | "snooze";
interface Props { incident: AttentionIncident; queryKey: QueryKey; refresh: () => Promise<AttentionIncident | undefined> }
const navigationLinks = (incident: AttentionIncident) => [...new Set(incident.nextSteps.flatMap(step => {
  if (step.kind !== "open") return [];
  const href = attentionInternalHref(step.href); return href ? [href] : [];
}))];
function ReadOnlyIncidentActions({ incident, adminRequired }: { incident: AttentionIncident; adminRequired: boolean }) {
  const links = navigationLinks(incident);
  return <div role="group" aria-label={t("attentionFlow.actionsFor", { title: incident.title })} className="mt-2 min-w-0 space-y-2 text-meta">
    <div className="flex flex-wrap gap-2">{links.map(href => <a key={href} href={href} className="text-accent underline">{t("attentionFlow.openRelated")}</a>)}</div>
    {adminRequired ? <p className="text-ink-3">{t("attentionFlow.adminRequired")}</p> : links.length === 0 && <p className="text-ink-3">{t("attentionFlow.noAction")}</p>}
  </div>;
}
export function AttentionIncidentActions(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (!scope || !role) return null;
  if (role !== "admin" || props.incident.state === "resolved") return <ReadOnlyIncidentActions incident={props.incident} adminRequired={role !== "admin" && props.incident.state !== "resolved"} />;
  return <ScopedAttentionIncidentActions key={JSON.stringify([props.incident.id, ...scope, role])} {...props} scope={scope} role={role} />;
}
function ScopedAttentionIncidentActions({ incident, queryKey, refresh, scope, role }: Props & { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient(), alive = useRef(true), [reviewed, setReviewed] = useState<string | null>(null), [resolution, setResolution] = useState<string | null>(null), [reading, setReading] = useState(false), [refreshFailed, setRefreshFailed] = useState(false), [receipt, setReceipt] = useState<AttentionActionReceipt | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const flowKey = ["attention-action-flow", incident.id, ...scope, role];
  const flow = useQuery<Flow>({ queryKey: flowKey, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const observe = useObserveMode({ enabled: role === "admin" });
  const delugeReview = observe.observing && canReviewDelugeRejection(incident);
  const current = () => isCurrentLibraryAdmin(qc, scope);
  const currentIncident = () => {
    const state = qc.getQueryState<AttentionPage>(queryKey), age = state ? Date.now() - state.dataUpdatedAt : NaN;
    return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && age >= 0 && age < 30_000 ? state.data?.incidents.find(row => row.id === incident.id) : undefined;
  };
  const settle = (operationId: string, next: Flow) => qc.setQueryData<Flow>(flowKey, previous => settleAttentionFlow(previous, operationId, next));
  const mutate = useMutation({ retry: false,
    mutationFn: async ({ action, operationId, snapshot, deluge = false }: { action: Action; operationId: string; snapshot: AttentionIncident; deluge?: boolean }) => {
      requireLibraryBatchAuthority(qc, scope, !deluge);
      if (deluge) {
        const state = qc.getQueryState<ObserveState>(OBSERVE_QUERY_KEY);
        const age = state ? Date.now() - state.dataUpdatedAt : NaN;
        if (action !== "resolve" || !delugeReview || !canReviewDelugeRejection(snapshot) ||
            state?.status !== "success" || state.isInvalidated || state.data?.observe !== true ||
            !(age >= 0 && age < RUNTIME_STATE_STALE_MS)) throw new Error(t("attentionFlow.reviewRequired"));
      }
      if (!alive.current || !sameAttentionReview(currentIncident(), snapshot, action) || reviewed !== snapshot.revision || qc.getQueryData<Flow>(flowKey)) throw new Error(t("attentionFlow.reviewRequired"));
      qc.setQueryData<Flow>(flowKey, (): Flow => ({ operationId, stage: "pending" }));
      const endpoint = deluge ? "resolve-deluge-rejection" : "action";
      const payload = deluge ? { expectedRevision: snapshot.revision, operationId, confirm: true }
        : { action, expectedRevision: snapshot.revision, operationId, ...(action === "snooze" ? { hours: 24 } : {}) };
      try { return readAttentionReceipt(await api<unknown>(`/operations/attention/${encodeURIComponent(snapshot.id)}/${endpoint}`, { method: "POST", body: JSON.stringify(payload) }), snapshot.id, action, operationId); }
      catch (error) { settle(operationId, { operationId, stage: "uncertain" }); throw error; }
    },
    onSuccess: async (value, variables) => {
      settle(variables.operationId, null);
      if (!alive.current || !current()) return;
      setReceipt(value); setReviewed(null); setResolution(null);
      await refresh();
    },
  });
  const readCurrent = async () => {
    if (!current() || flow.data?.stage === "pending" || reading) return;
    setReviewed(null); setResolution(null); setReading(true); setReceipt(null); setRefreshFailed(false);
    try { const value = await refresh(); if (alive.current && current() && value?.id === incident.id) setResolution(value.revision); }
    catch { if (alive.current && current()) setRefreshFailed(true); }
    finally { if (alive.current) setReading(false); }
  };
  const pending = flow.data?.stage === "pending", canReview = !pending && !reading && (flow.data?.stage !== "uncertain" || resolution === incident.revision);
  const links = navigationLinks(incident);
  const actions: Action[] = incident.state === "resolved" ? [] : [
    ...(incident.actions.includes("retest") && incident.nextSteps.some(step => step.kind === "action" && step.action === "retest") ? ["retest" as const] : []), "resolve", "snooze",
  ];
  const actionButton = (action: Action) => <Button key={action} disabled={!observe.mutationsAllowed || pending || reading || Boolean(flow.data) || reviewed !== incident.revision || !sameAttentionReview(currentIncident(), incident, action)} onClick={() => mutate.mutate({ action, operationId: createRequestId(), snapshot: incident })}>{t(`attentionFlow.action.${action}`)}</Button>;
  return <div role="group" aria-label={t("attentionFlow.actionsFor", { title: incident.title })} className="mt-2 min-w-0 space-y-2 text-meta">
    <div className="flex flex-wrap gap-2">{links.map(href => <a key={href} href={href} className="text-accent underline">{t("attentionFlow.openRelated")}</a>)}</div>
    {actions.length > 0 && role === "admin" && <>
      <label className="flex items-start gap-2"><input type="checkbox" checked={reviewed === incident.revision} disabled={!canReview} onChange={event => {
        if (!current() || !canReview) return;
        if (event.target.checked && flow.data?.stage === "uncertain") settle(flow.data.operationId, null);
        setReviewed(event.target.checked ? incident.revision : null);
      }} /><span>{t("attentionFlow.review", { title: incident.title })}</span></label>
      {actions.includes("retest") && <div>{actionButton("retest")}</div>}
      {actions.includes("retest") && <p className="text-ink-3">{t("attentionFlow.recheckHint")}</p>}
      <details><summary className="cursor-pointer text-accent">{t("attentionFlow.manualActions")}</summary><p className="my-2 text-ink-3">{t("attentionFlow.manualHint")}</p><div className="flex flex-wrap gap-2">{actionButton("resolve")}{actionButton("snooze")}</div></details>
      {delugeReview ? <>
        <p>{t("attentionFlow.delugeHint")}</p>
        <Button disabled={pending || reading || Boolean(flow.data) || reviewed !== incident.revision ||
          !sameAttentionReview(currentIncident(), incident, "resolve")}
          onClick={() => mutate.mutate({ action: "resolve", deluge: true, operationId: createRequestId(), snapshot: incident })}>
          {t("attentionFlow.delugeConfirm")}
        </Button>
      </> : !observe.mutationsAllowed && <p>{t("attentionFlow.observeBlocked")}</p>}
      <Button variant="ghost" disabled={pending || reading} onClick={() => void readCurrent()}>{t("attentionFlow.refresh")}</Button>
    </>}
    {links.length === 0 && actions.length === 0 && <p className="text-ink-3">{t("attentionFlow.noAction")}</p>}
    {pending && <p role="status">{t("attentionFlow.pending")}</p>}
    {flow.data?.stage === "uncertain" && <p role="alert">{t("attentionFlow.uncertain")}</p>}
    {mutate.isError && !flow.data && <p role="alert">{t("attentionFlow.reviewRequired")}</p>}
    {refreshFailed && <p role="alert">{t("attentionFlow.invalidEvidence")}</p>}
    {receipt && <p role="status">{t(`attentionFlow.receipt.${receipt.outcome}`)} {receipt.jobId && <Link to="/activity" className="text-accent underline">{t("attentionFlow.activity")}</Link>}</p>}
  </div>;
}
