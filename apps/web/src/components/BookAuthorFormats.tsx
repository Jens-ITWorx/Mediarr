import { createRequestId } from "../lib/request-id.js";
import { useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { SessionResponse } from "@mediarr/contracts";
import type { AuthorFormatReview, AuthorFormatSelection } from "@mediarr/contracts/requests/book-author-formats";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { bookAuthorReviewPath, claimAuthorFormatFlow, isBookAuthorAck, parseBookAuthorReview, settleAuthorFormatFlow, type AuthorFormatFlow } from "../lib/book-author-formats.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button, TextInput } from "./ui/index.js";

export function BookAuthorFormats({ authorId, authorName, detailReady }: { authorId: string; authorName: string; detailReady: boolean }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess && !session.isError ? session.data : undefined);
  const [open, setOpen] = useState(false);
  const scopeKey = JSON.stringify([authorId, ...(scope ?? []), session.data?.user.role]);
  useLayoutEffect(() => { setOpen(false); }, [scopeKey]);
  const allowed = scope !== null && session.data?.user.role === "admin";
  return <>
    <Button variant="secondary" disabled={!allowed || !detailReady || open} onClick={() => setOpen(true)}>{t("bookAuthorFormats.open")}</Button>
    {open && allowed && scope && <AuthorFormatDialog key={JSON.stringify([authorId, ...scope])} authorId={authorId} authorName={authorName} detailReady={detailReady} scope={scope} onClose={() => setOpen(false)} />}
  </>;
}
function AuthorFormatDialog({ authorId, authorName, detailReady, scope, onClose }: { authorId: string; authorName: string; detailReady: boolean; scope: readonly [string, boolean]; onClose: () => void }) {
  const qc = useQueryClient(), session = useSession(), observe = useObserveMode();
  const flowKey = ["books", "author-format-flow", authorId, ...scope, "admin"] as const;
  const tracking = useQuery<AuthorFormatFlow | null>({ queryKey: flowKey, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const flow = tracking.data;
  const [formats, setFormats] = useState<AuthorFormatSelection>(() => flow?.formats ? [...flow.formats] : []), [clearAll, setClearAll] = useState(() => !!flow && flow.formats.length === 0);
  const [request, setRequest] = useState<{ formats: AuthorFormatSelection; generation: number; after?: string; expectedRevision?: string; resetOperationId?: string } | null>(null);
  const [viewPhase, setPhase] = useState<"idle" | "preflight" | "issued" | "uncertain" | "saved" | "error">("idle");
  const phase = flow?.stage ?? viewPhase;
  const [message, setMessage] = useState<string | null>(null);
  const generation = useRef(0), alive = useRef(true), preflight = useRef<AbortController | null>(null);
  const live = useRef({ detailReady, allowed: observe.mutationsAllowed }); live.current = { detailReady, allowed: observe.mutationsAllowed };
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; preflight.current?.abort(); }; }, []);
  const pending = phase === "issued" || phase === "preflight";
  useConfigurationNavigationGuard(false, phase === "issued", t("bookAuthorFormats.applying"));
  const current = () => alive.current && live.current.detailReady && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === "admin";
  const review = useQuery({
    queryKey: ["books", "author-formats-review", authorId, ...scope, request], enabled: request !== null,
    retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      const ticket = request!;
      if (!current() || ticket.generation !== generation.current) throw new Error(t("bookAuthorFormats.stale"));
      const path = bookAuthorReviewPath(authorId, ticket.formats, ticket.after && ticket.expectedRevision ? { after: ticket.after, expectedRevision: ticket.expectedRevision } : undefined);
      const parsed = parseBookAuthorReview(await api<unknown>(path, { signal }), authorId, ticket.formats, ticket.after);
      if (!current() || ticket.generation !== generation.current || !parsed || (ticket.expectedRevision && parsed.revision !== ticket.expectedRevision)) throw new Error(t("bookAuthorFormats.stale"));
      if (ticket.resetOperationId) qc.setQueryData<AuthorFormatFlow | null>(flowKey, old => {
        if (!old || old.operationId !== ticket.resetOperationId || old.stage === "issued" || old.stage === "preflight") return old;
        return null;
      });
      return parsed;
    },
  });
  const evidence = request && review.isSuccess && !review.isFetching && request.generation === generation.current ? review.data : null;
  const reviewNow = () => { if (current()) { setMessage(null); setPhase("idle"); setRequest({ formats: [...formats], generation: ++generation.current, ...(flow && (flow.stage === "uncertain" || flow.stage === "saved") ? { resetOperationId: flow.operationId } : {}) }); } };
  const edit = (next: AuthorFormatSelection) => { if (flow?.stage === "saved") qc.setQueryData<AuthorFormatFlow | null>(flowKey, old => old?.operationId === flow.operationId && old.stage === "saved" ? null : old); generation.current++; setFormats(next); setRequest(null); setMessage(null); setPhase("idle"); };
  const close = () => { if (phase !== "issued") { preflight.current?.abort(); const old = qc.getQueryData<AuthorFormatFlow | null>(flowKey); if (old?.stage === "preflight") qc.setQueryData<AuthorFormatFlow | null>(flowKey, current => settleAuthorFormatFlow(current, old.operationId, null)); generation.current++; onClose(); } };
  const apply = async () => {
    if (!current() || !live.current.allowed || !evidence || pending || phase === "uncertain" || evidence.counts.changedWorks === 0) return;
    const ticket: AuthorFormatReview = structuredClone(evidence), turn = generation.current, operationId = createRequestId();
    let claimed = false;
    if (!qc.getQueryState(flowKey)) return;
    qc.setQueryData<AuthorFormatFlow | null>(flowKey, old => {
      if (old === undefined) return undefined;
      const next = claimAuthorFormatFlow(old, operationId, ticket); if (!next) return old;
      claimed = true; return next;
    });
    if (!claimed) return;
    const settle = (stage: AuthorFormatFlow["stage"] | null) => qc.setQueryData<AuthorFormatFlow | null>(flowKey, old => settleAuthorFormatFlow(old, operationId, stage));
    const controller = new AbortController(); preflight.current = controller; setPhase("preflight"); setMessage(null);
    let sent = false;
    try {
      const [actor, mode, refreshed] = await Promise.all([session.refetch(), observe.refetch(), api<unknown>(bookAuthorReviewPath(authorId, ticket.formats), { signal: controller.signal })]);
      const fresh = parseBookAuthorReview(refreshed, authorId, ticket.formats);
      controller.signal.throwIfAborted();
      if (!current() || turn !== generation.current || actor.data?.user.id !== scope[0] || actor.data.user.role !== "admin" || mode.isError || mode.data?.observe !== false || !fresh || fresh.revision !== ticket.revision) throw new Error(t("bookAuthorFormats.stale"));
      if (qc.getQueryData<AuthorFormatFlow | null>(flowKey)?.operationId !== operationId) throw new Error(t("bookAuthorFormats.stale"));
      sent = true; settle("issued"); setPhase("issued");
      // An issued PUT is never aborted or automatically repeated. The server owns one atomic transaction.
      const ack = await api<unknown>(`/books/authors/${encodeURIComponent(authorId)}/formats`, { method: "PUT", body: JSON.stringify({ formats: ticket.formats, expectedRevision: ticket.revision }) });
      if (!isBookAuthorAck(ack, ticket)) throw new Error(t("bookAuthorFormats.uncertain"));
      settle("saved");
      if (current() && turn === generation.current) {
        setPhase("saved"); setRequest(null); setFormats([]); setClearAll(false);
        setMessage(t("bookAuthorFormats.saved", { count: ticket.counts.changedWorks }));
        void qc.invalidateQueries({ queryKey: ["books"] });
      }
    } catch (error) {
      settle(sent ? "uncertain" : null);
      if (alive.current && turn === generation.current) { if (!sent) setRequest(null); setPhase(sent ? "uncertain" : "error"); setMessage(sent ? t("bookAuthorFormats.uncertain") : error instanceof Error ? error.message : t("bookAuthorFormats.stale")); }
    } finally { if (preflight.current === controller) preflight.current = null; }
  };
  const footer = <DirtyFormActions surface="dialog" dirty={formats.length > 0 || clearAll || phase === "uncertain"} busy={pending} label={t("bookAuthorFormats.open")} className="flex flex-wrap justify-end gap-2">
    <Button variant="ghost" disabled={phase === "issued"} onClick={close}>{t("bookAuthorFormats.cancel")}</Button>
    <Button variant="secondary" disabled={pending || !current() || (!formats.length && !clearAll)} onClick={reviewNow}>{phase === "uncertain" ? t("bookAuthorFormats.refresh") : t("bookAuthorFormats.review")}</Button>
    {evidence && <Button variant="primary" disabled={pending || phase === "uncertain" || !live.current.allowed || !current() || evidence.counts.changedWorks === 0} onClick={() => void apply()}>{pending ? t("bookAuthorFormats.applying") : t("bookAuthorFormats.apply")}</Button>}
  </DirtyFormActions>;
  return <WorkspaceDialog open onClose={close} closeDisabled={phase === "issued"} title={t("bookAuthorFormats.title")} footer={footer} footerActive={formats.length > 0 || clearAll || pending || phase === "uncertain"} width="3xl">
    <div className="space-y-3 text-ui text-ink-2">
      <p>{t("bookAuthorFormats.scope", { author: authorName })}</p><p>{t("bookAuthorFormats.preserved")}</p><p className="text-meta text-ink-3">{t("bookAuthorFormats.limit")}</p>
      <fieldset disabled={pending || phase === "uncertain"} className="flex flex-wrap gap-4">
        {(["epub", "pdf", "azw3", "mobi"] as const).map(format => <label key={format} className="inline-flex items-center gap-2"><TextInput type="checkbox" className="w-auto" disabled={clearAll} checked={formats.includes(format)} onChange={event => edit(event.target.checked ? [...formats, format].sort() : formats.filter(value => value !== format))} />{format.toUpperCase()}</label>)}
      </fieldset>
      <label className="flex items-center gap-2"><TextInput type="checkbox" className="w-auto" checked={clearAll} disabled={pending || phase === "uncertain"} onChange={event => { setClearAll(event.target.checked); edit([]); }} />{t("bookAuthorFormats.clear")}</label>
      {clearAll && <p className="text-meta">{t("bookAuthorFormats.clearConfirm")}</p>}
      {!observe.mutationsAllowed && <p role="status">{t("bookAuthorFormats.authority")}</p>}
      {review.isFetching && <p role="status">{t("bookAuthorFormats.loading")}</p>}
      {review.isError && <div role="alert"><p>{review.error.message || t("bookAuthorFormats.error")}</p><Button disabled={pending || review.isFetching} onClick={() => { if (current()) void review.refetch(); }}>{t("bookAuthorFormats.retry")}</Button></div>}
      {(message || flow?.stage === "uncertain" || flow?.stage === "saved") && <p role={phase === "saved" ? "status" : "alert"}>{message ?? (flow?.stage === "saved" ? t("bookAuthorFormats.saved", { count: flow.counts.changedWorks }) : t("bookAuthorFormats.uncertain"))}</p>}
      {evidence && <>
        <p className="font-medium">{t("bookAuthorFormats.changed", { changed: evidence.counts.changedWorks, total: evidence.counts.works })}</p>
        <p>{t("bookAuthorFormats.targets", { added: evidence.counts.addedTargets, updated: evidence.counts.updatedTargets, removed: evidence.counts.removedTargets, unchanged: evidence.counts.unchangedTargets })}</p>
        {evidence.counts.changedWorks === 0 && <p>{t("bookAuthorFormats.unchanged")}</p>}
        <p className="text-meta text-ink-3">{t("bookAuthorFormats.page")}</p>
        <ul className="divide-y divide-rule">{evidence.works.map(work => <li key={work.id} className="min-w-0 py-3">
          <Link to="/books/$id" params={{ id: work.id }} className="break-words font-medium underline">{work.title}</Link>
          {!work.monitored && <p className="text-meta">{t("bookAuthorFormats.paused")}</p>}
          <p className="text-meta">{t(work.changed ? "bookAuthorFormats.changedRow" : "bookAuthorFormats.sameRow")}</p>
          <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-meta"><dt>{t("bookAuthorFormats.before")}</dt><dd className="break-words">{work.before.map(target => `${target.format.toUpperCase()}${target.editionId ? ` (${target.editionId})` : ""}`).join(", ") || t("bookAuthorFormats.none")}</dd><dt>{t("bookAuthorFormats.after")}</dt><dd className="break-words">{work.after.map(target => `${target.format.toUpperCase()}${target.editionId ? ` (${target.editionId})` : ""}`).join(", ") || t("bookAuthorFormats.none")}</dd></dl>
          {work.after.some(target => target.id === null) && <p className="text-meta text-ink-3">{t("bookAuthorFormats.newTarget")}</p>}
        </li>)}</ul>
        {evidence.nextAfter && <Button disabled={pending} onClick={() => setRequest({ formats: [...formats], generation: generation.current, after: evidence.nextAfter!, expectedRevision: evidence.revision })}>{t("bookAuthorFormats.next")}</Button>}
      </>}
    </div>
  </WorkspaceDialog>;
}
