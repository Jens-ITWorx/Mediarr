import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionResponse } from "@mediarr/contracts";
import { canOperate, isCurrentMixedReadScope, mixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import { createRequestId } from "../lib/request-id.js";
import { claimManualVideo, manualVideoBlocked, manualVideoMutationFence, manualVideoGrabReceipt, overrideStillMatches, sameManualVideoIntent, settleManualVideo, type ManualVideoFlow, type ManualVideoIntent } from "../lib/manual-video-acquire.js";
import { Button } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { t } from "../i18n/messages.js";
interface CurrentVideoContext { identity: string; intentFor: (groupKey: string) => ManualVideoIntent | null; allowed: boolean; accepted: (groupKey: string) => boolean; refusal?: (groupKey: string) => string[] | null }
/** One actor-wide fence remains visible generically across role/Adult changes, with no old target disclosure. */
export function useManualVideoAcquire(actor: string, context: CurrentVideoContext) {
  const qc = useQueryClient(), key = ["manual-video-acquire-flow", actor] as const;
  const issuedKey = ["manual-video-issued", actor] as const;
  const history = useMutationState({ filters: { mutationKey: issuedKey }, select: mutation => ({ status: mutation.state.status }) });
  const hasIssuedFence = () => manualVideoMutationFence(qc.getMutationCache().findAll({ mutationKey: issuedKey }).map(mutation => mutation.state));
  const tracking = useQuery<ManualVideoFlow | null>({ queryKey: key, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const alive = useRef(true), live = useRef(context); live.current = context;
  const work = useRef<{ operationId: string; issued: boolean; controller: AbortController } | null>(null), answer = useRef<((confirmed: boolean) => void) | null>(null);
  const [confirmation, setConfirmation] = useState<{ operationId: string; intent: ManualVideoIntent; title: string; evidence: ReactNode } | null>(null), [message, setMessage] = useState<string | null>(null);
  const owner = (operationId: string) => qc.getQueryData<ManualVideoFlow | null>(key)?.operationId === operationId;
  const settle = (operationId: string, stage: ManualVideoFlow["stage"] | null, grabId?: string) => qc.setQueryData<ManualVideoFlow | null>(key, old => settleManualVideo(old, operationId, stage, grabId));
  const current = (intent: ManualVideoIntent) => {
    const now = live.current;
    const currentIntent = now.intentFor(intent.groupKey);
    return alive.current && now.allowed && currentIntent !== null && canOperate(intent.role) && isCurrentMixedReadScope(qc, [intent.actor, intent.adult]) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === intent.role && sameManualVideoIntent({ ...currentIntent, ...(intent.override ? { override: intent.override } : {}) }, intent) && (intent.override ? overrideStillMatches(intent.override, now.refusal?.(intent.groupKey) ?? null) : now.accepted(intent.groupKey));
  };
  const dismiss = (confirmed: boolean) => { const resolve = answer.current; answer.current = null; setConfirmation(null); resolve?.(confirmed); };
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; answer.current?.(false); answer.current = null; const pending = work.current; if (pending && !pending.issued) { pending.controller.abort(); settle(pending.operationId, null); } };
  }, []);
  const contextIdentity = context.identity;
  useLayoutEffect(() => {
    const pending = work.current;
    if (pending && !pending.issued && (!confirmation || !current(confirmation.intent))) { pending.controller.abort(); dismiss(false); settle(pending.operationId, null); }
  }, [contextIdentity, context.allowed]);
  type PendingWork = { operationId: string; issued: boolean; controller: AbortController };
  const issueSlot = useRef<{ operationId: string; intent: ManualVideoIntent; pending: PendingWork } | null>(null);
  const issued = useMutation({ mutationKey: issuedKey, gcTime: Infinity, retry: false,
    mutationFn: async ({ operationId }: { operationId: string }): Promise<{ issued: false } | { issued: true; grabId: string }> => {
      const ticket = issueSlot.current;
      if (!ticket || ticket.operationId !== operationId) return { issued: false };
      issueSlot.current = null;
      const { intent, pending } = ticket;
      const prior = qc.getMutationCache().findAll({ mutationKey: issuedKey });
      if (!current(intent) || !owner(operationId) || pending.controller.signal.aborted || prior.some(mutation => mutation.state.status === "error") || prior.filter(mutation => mutation.state.status === "pending").length > 1) return { issued: false };
      pending.issued = true; settle(operationId, "issued");
      const value = await api<unknown>("/search/acquire-candidate", { method: "POST", body: JSON.stringify({ resourceRef: intent.resourceRef, groupKey: intent.groupKey, attemptId: intent.attemptId, ...(intent.representationTag ? { representationTag: intent.representationTag } : {}), ...(intent.override?.length ? { override: { reasons: intent.override } } : {}), ...(intent.comparisonFingerprint !== null && !intent.legacyPack ? { videoComparisonReview: { snapshotId: intent.snapshotId, configFingerprint: intent.configFingerprint, fingerprint: intent.comparisonFingerprint } } : {}) }) });
      const grabId = manualVideoGrabReceipt(value, intent);
      if (!grabId) throw new Error(t("videoCompare.uncertain"));
      return { issued: true, grabId };
    },
    onSuccess: (outcome, variables) => {
      // The API receipt was validated, or this operation is known not to have issued.
      // Remove only its mutation; unknown/error and other pending operations retain their fence.
      if (outcome.issued && !outcome.grabId) return;
      const exact = qc.getMutationCache().findAll({ mutationKey: issuedKey }).find(mutation => {
        const input = mutation.state.variables;
        return input !== null && typeof input === "object" && "operationId" in input && input.operationId === variables.operationId;
      });
      if (exact) qc.getMutationCache().remove(exact);
    },
  });
  const acquire = async (groupKey: string, title: string, evidence: ReactNode = null, override?: string[]) => {
    const candidateIntent = live.current.intentFor(groupKey);
    if (!candidateIntent || !live.current.allowed || hasIssuedFence() || !qc.getQueryState(key)) return;
    const intent = { ...candidateIntent, groupKey, ...(override?.length ? { override } : {}) }, operationId = createRequestId();
    if (!current(intent)) return;
    let claimed = false;
    qc.setQueryData<ManualVideoFlow | null>(key, old => { if (old === undefined) return undefined; const next = claimManualVideo(old, operationId, intent); if (!next) return old; claimed = true; return next; });
    if (!claimed) return;
    const pending = { operationId, issued: false, controller: new AbortController() }; work.current = pending; setMessage(null);
    try {
      const confirmed = await new Promise<boolean>(resolve => { answer.current = resolve; setConfirmation({ operationId, intent, title, evidence }); });
      if (!confirmed || !current(intent) || !owner(operationId)) { settle(operationId, null); return; }
      settle(operationId, "preflight");
      const [session, observe, mode] = await Promise.all([
        api<SessionResponse | null>("/auth/session", { signal: pending.controller.signal }), api<{ observe?: unknown }>("/operations/observe", { signal: pending.controller.signal }), api<{ semantics?: { mode?: unknown } }>("/operations/mode", { signal: pending.controller.signal }),
      ]);
      pending.controller.signal.throwIfAborted(); const scope = mixedReadScope(session);
      if (!current(intent) || !owner(operationId) || !scope || scope[0] !== intent.actor || scope[1] !== intent.adult || session?.user.role !== intent.role || observe?.observe !== false || mode?.semantics?.mode !== "normal") throw new Error(t("videoCompare.stale"));
      issueSlot.current = { operationId, intent, pending };
      const outcome = await issued.mutateAsync({ operationId });
      if (!outcome.issued) { settle(operationId, null); return; }
      settle(operationId, "accepted", outcome.grabId);
    } catch (error) {
      const owned = owner(operationId); settle(operationId, pending.issued ? "uncertain" : null);
      if (owned && alive.current && current(intent)) setMessage(pending.issued ? t("videoCompare.uncertain") : error instanceof Error ? error.message : t("videoCompare.stale"));
    } finally { if (work.current === pending) work.current = null; }
  };
  const flow = tracking.data;
  const accepted = (intent: ManualVideoIntent) => flow?.stage === "accepted" && sameManualVideoIntent(flow.intent, intent);
  const dialog = confirmation ? <WorkspaceDialog open onClose={() => dismiss(false)} title={t("videoCompare.confirmTitle")} width="2xl">
    <p className="break-words text-ui">{t("videoCompare.confirmCandidate", { title: confirmation.title })}</p>
    {confirmation.intent.override?.length ? <div className="mt-2 border-l-2 border-danger pl-3"><p className="text-meta font-medium">{t("videoCompare.overrideIntro")}</p><ul className="mt-1 space-y-1">{confirmation.intent.override.map(reason => <li key={reason} className="text-meta text-danger">{reason}</li>)}</ul></div> : null}
    {confirmation.evidence}
    {confirmation.intent.legacyPack && <p className="mt-2 text-meta">{t("videoCompare.pack")}</p>}
    <div className="mt-4 flex flex-wrap justify-end gap-2"><Button onClick={() => dismiss(false)}>{t("videoCompare.cancel")}</Button><Button variant="primary" onClick={() => dismiss(true)}>{t("videoCompare.confirmGrab")}</Button></div>
  </WorkspaceDialog> : null;
  return { acquire, flow, uncertain: history.some(entry => entry.status === "error") || flow?.stage === "uncertain", blocked: manualVideoBlocked(flow) || manualVideoMutationFence(history), accepted, dialog, feedback: message ?? (history.some(entry => entry.status === "error") || flow?.stage === "uncertain" ? t("videoCompare.uncertain") : history.some(entry => entry.status === "pending") || flow?.stage === "issued" || flow?.stage === "preflight" ? t("videoCompare.issuing") : flow?.stage === "accepted" ? t("videoCompare.accepted") : null) };
}
