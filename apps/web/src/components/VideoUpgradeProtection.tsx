import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionResponse, VideoUpgradeProtectionSnapshot } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { formatDateTime } from "../lib/format.js";
import { api } from "../lib/api.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { createRequestId } from "../lib/request-id.js";
import { claimProtection, protectionBlocked, protectionPath, protectionReceipt, protectionSnapshot, settleProtection, type ProtectionFlow, type ProtectionIntent, type ProtectionKind } from "../lib/video-upgrade-protection.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/** Inline Hero content: valid both as a direct fragment child and inside the Series state span. */
export function VideoUpgradeProtection({ kind, id }: { kind: ProtectionKind; id: string }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (session.isError) return <span className="basis-full text-meta" role="alert">{t("videoProtection.sessionError")} <Button onClick={() => void session.refetch()}>{t("videoProtection.retry")}</Button></span>;
  if (!scope || !role) return <span className="basis-full text-meta" role="status">{t("videoProtection.loading")}</span>;
  return <ScopedProtection key={JSON.stringify([kind, id, ...scope, role])} kind={kind} id={id} scope={scope} role={role} />;
}
function ScopedProtection({ kind, id, scope, role }: { kind: ProtectionKind; id: string; scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient(), path = protectionPath(kind, id);
  const key = ["video-upgrade-protection", kind, id, ...scope, role] as const;
  const flowKey = ["video-upgrade-protection-flow", kind, id, ...scope, role] as const;
  const flowQuery = useQuery<ProtectionFlow | null>({ queryKey: flowKey, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const flow = flowQuery.data, pending = flow?.stage === "preflight" || flow?.stage === "issued";
  const observe = useObserveMode({ enabled: role === "admin" }), mode = useRuntimeMode({ enabled: role === "admin" });
  const allowed = role === "admin" && observe.mutationsAllowed && mode.normal;
  const [draft, setDraft] = useState<VideoUpgradeProtectionSnapshot | null>(null), [message, setMessage] = useState<string | null>(null), [reading, setReading] = useState(false);
  const launcher = useRef<HTMLButtonElement | null>(null), returnFocus = useRef(false);
  const alive = useRef(true), generation = useRef(0), live = useRef({ allowed }); live.current = { allowed };
  const preflight = useRef<{ controller: AbortController; operationId: string; issued: boolean } | null>(null), review = useRef<AbortController | null>(null);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === role;
  const owner = (operationId: string) => qc.getQueryData<ProtectionFlow | null>(flowKey)?.operationId === operationId;
  const settle = (operationId: string, stage: ProtectionFlow["stage"] | null, snapshot?: VideoUpgradeProtectionSnapshot) => qc.setQueryData<ProtectionFlow | null>(flowKey, old => settleProtection(old, operationId, stage, snapshot));
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; generation.current++; review.current?.abort(); review.current = null; const work = preflight.current; if (work && !work.issued) { work.controller.abort(); settle(work.operationId, null); } };
  }, []);
  const read = async (signal: AbortSignal) => {
    if (!current()) throw new Error(t("videoProtection.stale"));
    const raw = await api<unknown>(path, { signal }); signal.throwIfAborted();
    const value = protectionSnapshot(raw, kind, id);
    if (!current() || !value) throw new Error(t("videoProtection.invalid"));
    return value;
  };
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => read(signal), retry: false, staleTime: Infinity, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false });
  const snapshot = query.isSuccess && !query.isFetching ? query.data : null;
  useEffect(() => {
    if (!draft && returnFocus.current && launcher.current && !launcher.current.disabled) { returnFocus.current = false; launcher.current.focus(); }
  }, [draft, snapshot?.revision, allowed]);
  const freshAuthority = async (signal: AbortSignal) => {
    const [actor, observing, runtime] = await Promise.all([
      api<SessionResponse | null>("/auth/session", { signal }), api<{ observe?: unknown }>("/operations/observe", { signal }), api<{ semantics?: { mode?: unknown } }>("/operations/mode", { signal }),
    ]);
    signal.throwIfAborted(); const actorScope = mixedReadScope(actor);
    if (!current() || role !== "admin" || !live.current.allowed || actor?.user.role !== "admin" || !actorScope || actorScope[0] !== scope[0] || actorScope[1] !== scope[1] || observing?.observe !== false || runtime?.semantics?.mode !== "normal") throw new Error(t("videoProtection.stale"));
  };
  const apply = async () => {
    if (!current() || !live.current.allowed || !draft || !snapshot || query.isFetching || draft.revision !== snapshot.revision || protectionBlocked(qc.getQueryData<ProtectionFlow | null>(flowKey)) || !qc.getQueryState(flowKey)) return;
    const ticket: ProtectionIntent = { kind, id, protected: !draft.protected, expectedRevision: draft.revision }, operationId = createRequestId(), turn = generation.current;
    let claimed = false;
    qc.setQueryData<ProtectionFlow | null>(flowKey, old => { if (old === undefined) return undefined; const next = claimProtection(old, operationId, ticket); if (!next) return old; claimed = true; return next; });
    if (!claimed) return;
    setMessage(null); const work = { controller: new AbortController(), operationId, issued: false }; preflight.current = work;
    try {
      await freshAuthority(work.controller.signal); const fresh = await read(work.controller.signal);
      if (!current() || !live.current.allowed || turn !== generation.current || !owner(operationId) || fresh.revision !== ticket.expectedRevision || fresh.protected !== draft.protected) throw new Error(t("videoProtection.stale"));
      if (ticket.protected && fresh.activationState !== "available") throw new Error(t(fresh.activationState === "import_in_progress" ? "videoProtection.importBusy" : "videoProtection.reviewRequired"));
      work.issued = true; settle(operationId, "issued");
      // An issued PUT is never aborted or retried by navigation or scope changes.
      const raw = await api<unknown>(path, { method: "PUT", body: JSON.stringify({ protected: ticket.protected, expectedRevision: ticket.expectedRevision, operationId }) });
      const receipt = protectionReceipt(raw, ticket, operationId);
      if (!receipt) throw new Error(t("videoProtection.uncertain"));
      const owned = owner(operationId); settle(operationId, "saved", receipt);
      if (owned && current() && turn === generation.current) { returnFocus.current = true; setDraft(null); setMessage(null); }
    } catch (error) {
      const owned = owner(operationId); settle(operationId, work.issued ? "uncertain" : null);
      if (owned && current() && turn === generation.current) { if (!work.issued) { returnFocus.current = true; setDraft(null); } setMessage(work.issued ? t("videoProtection.uncertain") : error instanceof Error ? error.message : t("videoProtection.stale")); }
    } finally { if (preflight.current === work) preflight.current = null; }
  };
  const refreshed = useRef(new Set<string>());
  useEffect(() => {
    if (flow?.stage !== "saved" || !current() || refreshed.current.has(flow.operationId)) return;
    refreshed.current.add(flow.operationId); const turn = generation.current, operationId = flow.operationId;
    void Promise.all([qc.invalidateQueries({ queryKey: key, exact: true }, { throwOnError: true }), qc.invalidateQueries({ queryKey: [kind === "movie" ? "movie" : "series", id], exact: true }, { throwOnError: true })]).catch(() => { if (current() && turn === generation.current && owner(operationId)) setMessage(t("videoProtection.refreshFailed")); });
  }, [flow?.stage, flow?.operationId, qc]);
  const readCurrent = async () => {
    const previous = qc.getQueryData<ProtectionFlow | null>(flowKey);
    if (!current() || role !== "admin" || review.current !== null || !previous || !["uncertain", "reviewed"].includes(previous.stage)) return;
    const controller = new AbortController(), turn = generation.current; review.current = controller; setReading(true); setMessage(null);
    const owns = () => review.current === controller && current() && generation.current === turn && owner(previous.operationId);
    try {
      await freshAuthority(controller.signal); const fresh = await read(controller.signal);
      if (!owns()) return;
      qc.setQueryData<ProtectionFlow | null>(flowKey, old => old?.operationId === previous.operationId && ["uncertain", "reviewed"].includes(old.stage) ? { ...old, stage: "reviewed", snapshot: fresh } : old);
    } catch (error) { if (owns()) setMessage(error instanceof Error ? error.message : t("videoProtection.stale")); }
    finally { if (review.current === controller) { review.current = null; if (current() && turn === generation.current) setReading(false); } }
  };
  const acceptCurrent = () => {
    const previous = qc.getQueryData<ProtectionFlow | null>(flowKey);
    if (!current() || !live.current.allowed || review.current !== null || previous?.stage !== "reviewed" || !previous.snapshot) return;
    qc.setQueryData<ProtectionFlow | null>(flowKey, old => old?.operationId === previous.operationId && old.stage === "reviewed" ? null : old);
    generation.current++; returnFocus.current = true; setDraft(null); setMessage(null); void query.refetch();
  };
  const cancel = () => { if (pending || protectionBlocked(flow)) return; generation.current++; returnFocus.current = true; setDraft(null); setMessage(null); };
  const edit = () => { if (!current() || !live.current.allowed || !snapshot || protectionBlocked(qc.getQueryData<ProtectionFlow | null>(flowKey))) return; generation.current++; setDraft({ ...snapshot }); setMessage(null); };
  const refreshing = query.isFetching;
  return <span className="basis-full flex min-w-0 flex-wrap items-center gap-2 text-meta" aria-label={t("videoProtection.title")}>
    {query.isError ? <span role="alert">{t("videoProtection.readError")} <span>{query.error.message}</span> <Button onClick={() => void query.refetch()} disabled={refreshing}>{t("videoProtection.retry")}</Button></span> : !snapshot ? <span role="status">{t("videoProtection.loading")}</span> : <span role="status"><span>{t(snapshot.protected ? "videoProtection.on" : "videoProtection.off")}</span>{snapshot.updatedAt && <> · <time dateTime={snapshot.updatedAt}>{formatDateTime(snapshot.updatedAt)}</time></>}</span>}
    <span className="basis-full text-ink-3">{t("videoProtection.missingAllowed")}</span>
    {snapshot && <Button variant="ghost" disabled={refreshing || pending || reading} onClick={() => { setDraft(null); generation.current++; void query.refetch(); }}>{t("videoProtection.refresh")}</Button>}
    {role === "admin" && !allowed && <span className="basis-full text-ink-3">{t(observe.observing ? "videoProtection.observe" : "videoProtection.authority")}</span>}
    {role === "admin" && snapshot && !draft && <Button ref={launcher} disabled={!allowed || refreshing || protectionBlocked(flow)} onClick={edit}>{t(snapshot.protected ? "videoProtection.disable" : "videoProtection.enable")}</Button>}
    {draft && <span className="basis-full flex flex-wrap items-center gap-2 rounded-control border border-rule p-2">
      <span className="basis-full">{t(draft.protected ? "videoProtection.confirmDisable" : "videoProtection.confirmEnable")}</span>
      {!draft.protected && snapshot && snapshot.activationState !== "available" && <span role="status" className="basis-full">{t(snapshot.activationState === "import_in_progress" ? "videoProtection.importBusy" : "videoProtection.reviewRequired")}</span>}
      <Button disabled={pending || protectionBlocked(flow)} onClick={cancel}>{t("videoProtection.cancel")}</Button>
      <Button variant="primary" disabled={!allowed || !snapshot || snapshot.revision !== draft.revision || pending || protectionBlocked(flow) || (!draft.protected && snapshot?.activationState !== "available")} onClick={() => void apply()}>{t("videoProtection.confirm")}</Button>
    </span>}
    {pending && <span role="status">{t("videoProtection.saving")}</span>}
    {flow?.stage === "saved" && <span role="status">{t("videoProtection.saved")}</span>}
    {(message || flow?.stage === "uncertain") && <span role="alert" className="basis-full">{message ?? t("videoProtection.uncertain")}</span>}
    {(flow?.stage === "uncertain" || flow?.stage === "reviewed") && <Button disabled={!allowed || reading} onClick={() => void readCurrent()}>{t("videoProtection.readCurrent")}</Button>}
    {flow?.stage === "reviewed" && flow.snapshot && <span className="basis-full flex flex-wrap items-center gap-2"><span role="status">{t(flow.snapshot.protected ? "videoProtection.reviewedOn" : "videoProtection.reviewedOff")}</span><Button disabled={!allowed || reading} onClick={acceptCurrent}>{t("videoProtection.acceptCurrent")}</Button></span>}
  </span>;
}
