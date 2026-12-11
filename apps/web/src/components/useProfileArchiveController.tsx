import { createRequestId } from "../lib/request-id.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { archiveReceiptMatches, claimArchiveFlow, isArchiveBlocked, readArchiveProfiles, settleArchiveFlow, type ArchiveFlow, type ArchiveIntent } from "../lib/profile-archive-flow.js";
import { Button } from "./ui/index.js";

/** One canonical controller for Lifecycle archive and per-row Restore. Issued POSTs never retry. */
export function useProfileArchiveController(disabled: boolean) {
  const qc = useQueryClient(), session = useSession(), scope = mixedReadScope(session.data), role = session.data?.user.role;
  const key = ["profile-archive-flow", ...(scope ?? [null, null]), role ?? null] as const;
  const identity = JSON.stringify(key);
  const tracking = useQuery<ArchiveFlow | null>({ queryKey: key, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const [message, setMessage] = useState<string | null>(null), [reading, setReading] = useState(false);
  const alive = useRef(true), generation = useRef(0), live = useRef({ disabled, identity }); live.current = { disabled, identity };
  const preflight = useRef<{ controller: AbortController; operationId: string; key: readonly unknown[]; issued: boolean } | null>(null);
  const reviewAbort = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    alive.current = true; setMessage(null); setReading(false);
    return () => {
      alive.current = false; generation.current++; reviewAbort.current?.abort(); reviewAbort.current = null;
      const pending = preflight.current;
      if (pending && !pending.issued) {
        pending.controller.abort();
        qc.setQueryData<ArchiveFlow | null>(pending.key, old => settleArchiveFlow(old, pending.operationId, null));
      }
    };
  }, [identity, qc]);
  const current = () => alive.current && live.current.identity === identity && !!scope && session.isSuccess && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" && role === "admin";
  const freshAuthority = async (signal: AbortSignal) => {
    const [actor, observe, mode] = await Promise.all([
      api<unknown>("/auth/session", { signal }), api<{ observe?: unknown }>("/operations/observe", { signal }), api<{ semantics?: { mode?: unknown } }>("/operations/mode", { signal }),
    ]);
    signal.throwIfAborted();
    const actorScope = mixedReadScope(actor as Parameters<typeof mixedReadScope>[0]);
    if (!current() || !actorScope || actorScope[0] !== scope![0] || actorScope[1] !== scope![1] || !(actor && typeof actor === "object" && "user" in actor && actor.user && typeof actor.user === "object" && "role" in actor.user && actor.user.role === "admin") || observe?.observe !== false || mode?.semantics?.mode !== "normal") throw new Error(t("archiveGroup.stale"));
  };
  const settle = (flowKey: readonly unknown[], operationId: string, stage: ArchiveFlow["stage"] | null) => qc.setQueryData<ArchiveFlow | null>(flowKey, old => settleArchiveFlow(old, operationId, stage));
  const mutate = async (intent: ArchiveIntent) => {
    if (!current() || live.current.disabled || !qc.getQueryState(key)) return;
    const operationId = createRequestId(), ticket = { ...intent }, turn = generation.current;
    let claimed = false;
    qc.setQueryData<ArchiveFlow | null>(key, old => {
      if (old === undefined) return undefined;
      const next = claimArchiveFlow(old, operationId, ticket); if (!next) return old;
      claimed = true; return next;
    });
    if (!claimed) return;
    setMessage(null);
    const controller = new AbortController(), pending = { controller, operationId, key, issued: false }; preflight.current = pending;
    try {
      await freshAuthority(controller.signal);
      const profiles = readArchiveProfiles(await api<unknown>("/policy/profiles", { signal: controller.signal }));
      controller.signal.throwIfAborted();
      const target = profiles?.find(profile => profile.id === ticket.id);
      if (!current() || live.current.disabled || generation.current !== turn || !target || target.updatedAt !== ticket.expectedUpdatedAt || (ticket.archived && target.isDefault) || qc.getQueryData<ArchiveFlow | null>(key)?.operationId !== operationId) throw new Error(t("archiveGroup.stale"));
      pending.issued = true; settle(key, operationId, "issued");
      const receipt = await api<unknown>(`/policy/profiles/${encodeURIComponent(ticket.id)}/archive`, { method: "POST", body: JSON.stringify({ archived: ticket.archived, expectedUpdatedAt: ticket.expectedUpdatedAt, operationId }) });
      if (!archiveReceiptMatches(receipt, ticket, operationId)) throw new Error(t("archiveGroup.uncertain"));
      settle(key, operationId, "saved");
      // Known receipt settles its original scope even after unmount; never resurrect a purged flow.
    } catch (error) {
      settle(key, operationId, pending.issued ? "uncertain" : null);
      if (current() && generation.current === turn) setMessage(pending.issued ? t("archiveGroup.uncertain") : error instanceof Error ? error.message : t("archiveGroup.stale"));
    } finally { if (preflight.current === pending) preflight.current = null; }
  };
  const readCurrent = async () => {
    const flow = qc.getQueryData<ArchiveFlow | null>(key);
    if (!current() || reviewAbort.current !== null || !flow || !["uncertain", "reviewed"].includes(flow.stage)) return;
    const controller = new AbortController(), turn = generation.current; reviewAbort.current = controller; setReading(true); setMessage(null);
    const ownsReview = () => reviewAbort.current === controller && current() && generation.current === turn;
    try {
      await freshAuthority(controller.signal);
      const raw = await api<unknown>("/policy/profiles", { signal: controller.signal }), profiles = readArchiveProfiles(raw);
      controller.signal.throwIfAborted(); const reviewed = profiles?.find(profile => profile.id === flow.id);
      if (!ownsReview() || !reviewed) throw new Error(t("archiveGroup.stale"));
      qc.setQueryData<ArchiveFlow | null>(key, old => old?.operationId === flow.operationId && ["uncertain", "reviewed"].includes(old.stage) ? { ...old, stage: "reviewed", reviewed } : old);
      // The reviewed status is a narrow validated DTO; never inject an unvalidated full editor payload.
    } catch (error) { if (ownsReview()) setMessage(error instanceof Error ? error.message : t("archiveGroup.stale")); }
    finally { if (reviewAbort.current === controller) { reviewAbort.current = null; if (current() && generation.current === turn) setReading(false); } }
  };
  const acceptCurrent = () => {
    const flow = qc.getQueryData<ArchiveFlow | null>(key);
    if (!current() || reviewAbort.current !== null || flow?.stage !== "reviewed" || !flow.reviewed) return;
    qc.setQueryData<ArchiveFlow | null>(key, old => old?.operationId === flow.operationId && old.stage === "reviewed" ? null : old); setMessage(null);
    const turn = generation.current;
    void qc.invalidateQueries({ queryKey: ["policy-profiles"] }, { throwOnError: true }).catch(() => { if (current() && generation.current === turn) setMessage(t("archiveGroup.statusRefreshFailed")); });
  };
  const flow = tracking.data, isPending = flow?.stage === "preflight" || flow?.stage === "issued";
  const refreshed = useRef(new Set<string>());
  useEffect(() => {
    if (!flow || flow.stage !== "saved" || !current()) return;
    const receiptKey = `${identity}:${flow.operationId}`;
    if (refreshed.current.has(receiptKey)) return;
    refreshed.current.add(receiptKey);
    const turn = generation.current;
    void Promise.all([qc.invalidateQueries({ queryKey: ["policy-profiles"] }, { throwOnError: true }), qc.invalidateQueries({ queryKey: ["profile-references", flow.id] }, { throwOnError: true })]).catch(() => {
      if (current() && generation.current === turn) setMessage(t("archiveGroup.refreshFailed"));
    });
  }, [identity, flow?.operationId, flow?.stage, session.isSuccess, qc]);
  return { flow, isPending, blocked: isArchiveBlocked(flow), isSuccess: flow?.stage === "saved", message, reading, current: current(), mutate, readCurrent, acceptCurrent };
}
export type ProfileArchiveController = ReturnType<typeof useProfileArchiveController>;
export function ProfileArchiveFeedback({ controller }: { controller: ProfileArchiveController }) {
  const { flow } = controller;
  return <div className="space-y-2 text-meta">
    {controller.isPending && <p role="status">{t("policyExperience.updatingProfileVisibility")}</p>}
    {controller.isSuccess && <p role="status">{t("policyExperience.profileVisibilityUpdated")}</p>}
    {controller.message && <p role="alert">{controller.message}</p>}
    {flow?.stage === "uncertain" && !controller.message && <p role="alert">{t("archiveGroup.uncertain")}</p>}
    {(flow?.stage === "uncertain" || flow?.stage === "reviewed") && <Button disabled={!controller.current || controller.reading} onClick={() => void controller.readCurrent()}>{t("archiveGroup.readCurrent")}</Button>}
    {flow?.stage === "reviewed" && flow.reviewed && <>
      <p role="status">{t("archiveGroup.reviewed", { name: flow.reviewed.name, state: t(flow.reviewed.archivedAt === null ? "archiveGroup.activeState" : "archiveGroup.archivedState") })}</p>
      <Button disabled={!controller.current || controller.reading} onClick={controller.acceptCurrent}>{t("archiveGroup.acceptCurrent")}</Button>
    </>}
  </div>;
}
