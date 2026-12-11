import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { CollectionMembersReview, CollectionPartReview, SessionResponse } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { collectionMemberRequest, collectionPartAction, readCollectionMemberReceipt, readCollectionMembers, settleCollectionFlow, type CollectionMemberFlow, type CollectionMemberSetup } from "../lib/collection-catalogue-flow.js";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { createRequestId } from "../lib/request-id.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { SearchArtwork } from "./SearchArtwork.js";
import { ReviewCheckbox } from "./ReviewCheckbox.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { CollectionAddSetup } from "./CollectionAddSetup.js";

type Target = { id: string; providerId: string };
export function CollectionMissingParts({ id, providerId }: Target) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (!scope || role !== "admin") return null;
  return <ScopedCollectionMissingParts key={JSON.stringify([id, providerId, ...scope, role])} target={{ id, providerId }} scope={scope} role={role} />;
}
function ScopedCollectionMissingParts({ target, scope, role }: { target: Target; scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient(), headingId = useId(), [open, setOpen] = useState(false), [offset, setOffset] = useState(0);
  const key = ["collection-member-review", target.id, target.providerId, offset, ...scope, role];
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse>(["session"])?.user.role === role;
  const read = useQuery({ queryKey: key, enabled: open, retry: false, staleTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("collectionCatalogue.reviewRequired"));
      const page = readCollectionMembers(await api<unknown>(`/collections/${encodeURIComponent(target.id)}/member-review?offset=${offset}`, { signal }), target, offset);
      signal.throwIfAborted(); if (!current()) throw new Error(t("collectionCatalogue.reviewRequired")); return page;
    },
  });
  const page = read.isSuccess && !read.isFetching ? read.data : null;
  return <section aria-labelledby={headingId} className="space-y-4 rounded-panel border border-rule bg-raised p-4">
    <h2 id={headingId} className="text-title font-semibold">{t("collectionCatalogue.partsTitle")}</h2>
    <p className="text-ui text-ink-2">{t("collectionCatalogue.partsExplanation")}</p>
    <Button type="button" variant="secondary" aria-expanded={open} onClick={() => { if (open) void qc.cancelQueries({ queryKey: key, exact: true }); setOpen(value => !value); }}>{t(open ? "collectionCatalogue.closeParts" : "collectionCatalogue.openParts")}</Button>
    {open && <>
      {read.isFetching || read.isPending ? <p role="status">{t("collectionCatalogue.loading")}</p> : read.isError ? <QueryErrorState error={read.error} onRetry={() => void read.refetch()} code="COLLECTION-MEMBERS" /> : page && <>
        <p className="text-meta">{t("collectionCatalogue.pageWindow", { from: page.items.length ? page.offset + 1 : 0, to: page.offset + page.items.length, total: page.total })}</p>
        {!page.items.length ? <p>{t("collectionCatalogue.noParts")}</p> : role === "admin" ? <CollectionMemberActions key={JSON.stringify([page.offset, page.collectionRevision, page.items.map(row => row.revision)])} page={page} target={target} scope={scope} readKey={key} /> : <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{page.items.map(item => <PartCard key={item.tmdbId} item={item} />)}</div>}
        <div className="flex flex-wrap gap-2"><Button type="button" variant="ghost" disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - 25))}>{t("collectionCatalogue.previous")}</Button><Button type="button" variant="ghost" disabled={page.nextOffset === null} onClick={() => page.nextOffset !== null && setOffset(page.nextOffset)}>{t("collectionCatalogue.next")}</Button><Button type="button" variant="ghost" onClick={() => void read.refetch()}>{t("collectionCatalogue.refresh")}</Button></div>
      </>}
    </>}
  </section>;
}
function PartCard({ item, children }: { item: CollectionPartReview; children?: ReactNode }) {
  return <article className="min-w-0 rounded-control border border-rule p-3"><div className="flex min-w-0 gap-3"><div className={item.state === "not_registered" ? "opacity-50" : undefined}><SearchArtwork url={item.posterUrl} className="h-24 w-16" /></div><div className="min-w-0"><h3 className="break-words font-medium">{item.title}{item.year ? ` (${item.year})` : ""}</h3><p className="text-meta">{t(`collectionCatalogue.state.${item.state}`)}</p>{item.libraryTitle && <p className="break-words text-meta">{t("collectionCatalogue.registeredAs", { title: item.libraryTitle })}</p>}{item.monitored === false && <p className="text-meta">{t("collectionCatalogue.notFollowed")}</p>}{item.reason && <p className="text-meta">{t(`collectionCatalogue.reason.${item.reason}`)}</p>}{item.movieId && <Link to="/movie/$id" params={{ id: item.movieId }} className="text-meta text-accent underline">{t("collectionCatalogue.openMovie")}</Link>}</div></div>{item.state === "registered_unmonitored" && item.setup !== "usable" && <p className="mt-2 text-meta">{t("collectionCatalogue.fixExistingSetup")}</p>}{children}</article>;
}
function CollectionMemberActions({ page, target, scope, readKey }: { page: CollectionMembersReview; target: Target; scope: readonly [string, boolean]; readKey: readonly unknown[] }) {
  const qc = useQueryClient(), observe = useObserveMode(), alive = useRef(true), stopped = useRef(false);
  const [selected, setSelected] = useState<string[]>([]), [setup, setSetup] = useState<CollectionMemberSetup | null>(null), [reviewedKey, setReviewedKey] = useState<string | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; stopped.current = true; }; }, []);
  const flowKey = ["collection-member-flow", target.id, target.providerId, ...scope, "admin"];
  const flow = useQuery<CollectionMemberFlow | null>({ queryKey: flowKey, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const eligible = page.items.filter(item => collectionPartAction(item)), items = eligible.filter(item => selected.includes(item.tmdbId));
  const needsSetup = items.some(item => collectionPartAction(item) === "add"), draftKey = JSON.stringify([page.collectionRevision, items.map(item => [item.tmdbId, item.revision]), needsSetup ? setup : null]);
  const pending = flow.data?.stage === "pending";
  const settle = (operationId: string, next: CollectionMemberFlow) => qc.setQueryData<CollectionMemberFlow | null>(flowKey, previous => settleCollectionFlow(previous, operationId, next));
  const run = useMutation({ retry: false, mutationFn: async (input: { operationId: string; items: CollectionPartReview[]; setup: CollectionMemberSetup | null; draftKey: string }) => {
    requireLibraryBatchAuthority(qc, scope, true);
    const state = qc.getQueryState(readKey);
    if (!alive.current || !input.items.length || input.items.length > 25 || reviewedKey !== input.draftKey || input.draftKey !== draftKey || qc.getQueryData(flowKey) || state?.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated || state.data !== page) throw new Error(t("collectionCatalogue.reviewRequired"));
    stopped.current = false;
    let currentFlow: CollectionMemberFlow = { operationId: input.operationId, stage: "pending", completed: [], unsent: input.items.map(item => item.tmdbId), issued: null };
    qc.setQueryData(flowKey, currentFlow);
    let collectionRevision = page.collectionRevision;
    for (const item of input.items) {
      const existing = qc.getQueryData<CollectionMemberFlow | null>(flowKey);
      if (existing?.operationId !== input.operationId || existing.stage !== "pending") return;
      if (!alive.current || stopped.current || !isCurrentLibraryAdmin(qc, scope)) { currentFlow = { ...currentFlow, stage: "stopped" }; settle(input.operationId, currentFlow); return; }
      try { requireLibraryBatchAuthority(qc, scope, true); }
      catch { currentFlow = { ...currentFlow, stage: "stopped" }; settle(input.operationId, currentFlow); return; }
      let request: ReturnType<typeof collectionMemberRequest>;
      try { request = collectionMemberRequest(page, item, input.setup, createRequestId(), collectionRevision); }
      catch { currentFlow = { ...currentFlow, stage: "stopped" }; settle(input.operationId, currentFlow); return; }
      currentFlow = { ...currentFlow, issued: item.tmdbId, unsent: currentFlow.unsent.filter(id => id !== item.tmdbId) }; settle(input.operationId, currentFlow);
      try {
        const receipt = readCollectionMemberReceipt(await api<unknown>(`/collections/${encodeURIComponent(target.id)}/members/add-reviewed`, { method: "POST", body: JSON.stringify(request) }), target.id, item, request);
        collectionRevision = receipt.collectionRevision;
        currentFlow = { ...currentFlow, completed: [...currentFlow.completed, receipt], issued: null }; settle(input.operationId, currentFlow);
      } catch { currentFlow = { ...currentFlow, stage: "uncertain" }; settle(input.operationId, currentFlow); return; }
    }
    currentFlow = { ...currentFlow, stage: "complete" }; settle(input.operationId, currentFlow);
  } });
  const refresh = async () => {
    if (pending || !isCurrentLibraryAdmin(qc, scope)) return;
    setReviewedKey(null);
    const existing = qc.getQueryData<CollectionMemberFlow | null>(flowKey);
    if (!existing || existing.stage === "pending") return;
    try {
      const result = readCollectionMembers(await qc.fetchQuery({ queryKey: readKey, staleTime: 0 }), target, page.offset);
      if (isCurrentLibraryAdmin(qc, scope)) settle(existing.operationId, { ...existing, resolutionKey: JSON.stringify(result) });
    } catch { /* The read query displays Retry and the unresolved write fence remains. */ }
  };
  return <div className="space-y-3">
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{page.items.map(item => <PartCard key={item.tmdbId} item={item}>{collectionPartAction(item) && <ReviewCheckbox className="mt-3" disabled={pending || Boolean(flow.data)} checked={selected.includes(item.tmdbId)} onChange={checked => { setSelected(old => checked ? [...old, item.tmdbId] : old.filter(id => id !== item.tmdbId)); setReviewedKey(null); }} label={t(collectionPartAction(item) === "add" ? "collectionCatalogue.selectAdd" : "collectionCatalogue.selectFollow", { title: item.title })} />}</PartCard>)}</div>
    <Button type="button" variant="secondary" disabled={pending || Boolean(flow.data) || !eligible.length} onClick={() => { setSelected(eligible.map(item => item.tmdbId)); setReviewedKey(null); }}>{t("collectionCatalogue.selectPage", { count: eligible.length })}</Button>
    {needsSetup && <CollectionAddSetup scope={scope} disabled={pending || Boolean(flow.data)} onChange={value => { setSetup(value); setReviewedKey(null); }} />}
    <p className="text-meta">{t("collectionCatalogue.addEffect")}</p>
    {flow.data && <div role={flow.data.stage === "uncertain" ? "alert" : "status"}><p>{t(`collectionCatalogue.flow.${flow.data.stage}`, { completed: flow.data.completed.length, unsent: flow.data.unsent.length })}</p>{flow.data.completed.length > 0 && <ul>{flow.data.completed.map(receipt => <li key={receipt.operationId}>{page.items.find(item => item.tmdbId === receipt.tmdbId)?.title ?? receipt.tmdbId}: {t(`collectionCatalogue.receipt.${receipt.action}`)}</li>)}</ul>}</div>}
    {pending && <Button type="button" onClick={() => { stopped.current = true; }}>{t("collectionCatalogue.stopUnsent")}</Button>}
    {flow.data && !pending && <><Button type="button" variant="ghost" onClick={() => void refresh()}>{t("collectionCatalogue.refreshReview")}</Button><ReviewCheckbox checked={false} disabled={flow.data.resolutionKey !== JSON.stringify(page)} onChange={checked => { if (checked && flow.data?.resolutionKey === JSON.stringify(page) && isCurrentLibraryAdmin(qc, scope)) { qc.setQueryData(flowKey, null); setSelected([]); setReviewedKey(null); } }} label={t("collectionCatalogue.resolveFence")} /></>}
    {!flow.data && items.length > 0 && <><ReviewCheckbox disabled={needsSetup && !setup} checked={reviewedKey === draftKey} onChange={checked => setReviewedKey(checked ? draftKey : null)} label={t("collectionCatalogue.reviewItems", { count: items.length })} /><Button type="button" variant="primary" disabled={!observe.mutationsAllowed || reviewedKey !== draftKey || needsSetup && !setup || run.isPending} onClick={() => run.mutate({ operationId: createRequestId(), items: structuredClone(items), setup: needsSetup ? structuredClone(setup) : null, draftKey })}>{t("collectionCatalogue.apply", { count: items.length })}</Button></>}
    {!observe.mutationsAllowed && <p className="text-meta">{t("collectionCatalogue.observeBlocked")}</p>}
    {run.isError && !flow.data && <p role="alert">{t("collectionCatalogue.reviewRequired")}</p>}
  </div>;
}
