import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { collectionCreateRequest, readCollectionCreateReceipt, readCollectionSearch } from "../lib/collection-catalogue-flow.js";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { createRequestId } from "../lib/request-id.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { SearchArtwork } from "./SearchArtwork.js";
import { ReviewCheckbox } from "./ReviewCheckbox.js";
import { Button, QueryErrorState, TextInput } from "./ui/index.js";

type CreateFlow = { operationId: string; tmdbId: string; stage: "pending" | "uncertain" | "complete"; collectionId?: string } | null;
export function CollectionCataloguePicker({ onCreated, initialQuery }: { onCreated: (id: string) => void; /** AU-J03: a suggestion opens the picker with its first title searched */ initialQuery?: string | undefined }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return <p>{t("collectionCatalogue.adminRequired")}</p>;
  return <ScopedCollectionCataloguePicker key={JSON.stringify([...scope, "admin", initialQuery ?? ""])} scope={scope} onCreated={onCreated} initialQuery={initialQuery} />;
}
function ScopedCollectionCataloguePicker({ scope, onCreated, initialQuery }: { scope: readonly [string, boolean]; onCreated: (id: string) => void; initialQuery?: string | undefined }) {
  const qc = useQueryClient(), inputId = useId(), alive = useRef(true), observe = useObserveMode();
  const [typed, setTyped] = useState(initialQuery ?? ""), [query, setQuery] = useState(initialQuery ?? ""), [chosenId, setChosenId] = useState<string | null>(null);
  const [reviewed, setReviewed] = useState<string | null>(null), [resolution, setResolution] = useState<string | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => isCurrentLibraryAdmin(qc, scope);
  const key = ["collection-catalogue-search", query, ...scope, "admin"], flowKey = ["collection-catalogue-create-flow", ...scope, "admin", chosenId];
  const flow = useQuery<CreateFlow>({ queryKey: flowKey, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const search = useQuery({ queryKey: key, enabled: query.length >= 2, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("collectionCatalogue.reviewRequired"));
      const result = readCollectionSearch(await api<unknown>(`/collections/catalogue/search?q=${encodeURIComponent(query)}`, { signal }), query);
      signal.throwIfAborted(); if (!current()) throw new Error(t("collectionCatalogue.reviewRequired")); return result;
    },
  });
  const evidence = search.isSuccess && !search.isFetching ? search.data : null, choice = evidence?.results.find(row => row.tmdbId === chosenId);
  const choiceKey = choice?.revision ? JSON.stringify([choice.tmdbId, choice.revision]) : null;
  const settle = (key: readonly unknown[], operationId: string, next: CreateFlow) => qc.setQueryData<CreateFlow>(key, previous => previous?.operationId === operationId ? next : previous);
  const add = useMutation({ retry: false, mutationFn: async ({ operationId, choiceKey: expected, tmdbId }: { operationId: string; choiceKey: string; tmdbId: string }) => {
    requireLibraryBatchAuthority(qc, scope, true);
    const mutationFlowKey = ["collection-catalogue-create-flow", ...scope, "admin", tmdbId];
    const state = qc.getQueryState(key), loaded = state?.status === "success" ? readCollectionSearch(state.data, query) : null, chosen = loaded?.results.find(row => row.tmdbId === chosenId);
    if (!alive.current || !chosen || chosen.tmdbId !== tmdbId || state?.fetchStatus !== "idle" || state.isInvalidated || reviewed !== expected || JSON.stringify([chosen.tmdbId, chosen.revision]) !== expected || qc.getQueryData<CreateFlow>(mutationFlowKey)) throw new Error(t("collectionCatalogue.reviewRequired"));
    const request = collectionCreateRequest(chosen, operationId);
    qc.setQueryData<CreateFlow>(mutationFlowKey, (): CreateFlow => ({ operationId, tmdbId: chosen.tmdbId, stage: "pending" }));
    try { return readCollectionCreateReceipt(await api<unknown>("/collections/catalogue/add-reviewed", { method: "POST", body: JSON.stringify(request) }), request); }
    catch (error) { settle(mutationFlowKey, operationId, { operationId, tmdbId: chosen.tmdbId, stage: "uncertain" }); throw error; }
  }, onSuccess: (receipt, variables) => {
    const mutationFlowKey = ["collection-catalogue-create-flow", ...scope, "admin", variables.tmdbId];
    const existing = qc.getQueryData<CreateFlow>(mutationFlowKey);
    if (existing?.stage !== "pending" || existing.operationId !== variables.operationId || existing.tmdbId !== receipt.tmdbId) return;
    settle(mutationFlowKey, variables.operationId, { operationId: variables.operationId, tmdbId: receipt.tmdbId, stage: "complete", collectionId: receipt.collectionId });
    if (alive.current && current()) onCreated(receipt.collectionId);
  } });
  const pending = flow.data?.stage === "pending", uncertain = flow.data?.stage === "uncertain";
  const refresh = async () => {
    if (!current() || pending || !query) return;
    setReviewed(null); setResolution(null);
    const result = await search.refetch();
    if (alive.current && current() && result.isSuccess) {
      const selected = result.data.results.find(row => row.tmdbId === chosenId);
      if (selected?.revision && selected.dataState === "known") setResolution(JSON.stringify([selected.tmdbId, selected.revision]));
    }
  };
  return <div className="space-y-3 md:col-span-2">
    <label htmlFor={inputId} className="block text-ui font-medium">{t("collectionCatalogue.searchLabel")}</label>
    <div className="flex flex-wrap gap-2"><TextInput id={inputId} value={typed} maxLength={200} disabled={pending} onChange={event => { setTyped(event.target.value); setReviewed(null); }} className="min-w-0 flex-1" /><Button type="button" disabled={typed.trim().length < 2 || pending} onClick={() => { setChosenId(null); setReviewed(null); setResolution(null); setQuery(typed.trim()); }}>{t("collectionCatalogue.search")}</Button></div>
    <p className="text-meta text-ink-2">{t("collectionCatalogue.searchBound")}</p>
    {search.isFetching ? <p role="status">{t("collectionCatalogue.loading")}</p> : search.isError ? <QueryErrorState error={search.error} onRetry={() => void refresh()} code="COLLECTION-CATALOGUE" /> : evidence && <>
      {!evidence.configured ? <p role="status">{t("collectionCatalogue.notConfigured")}</p> : !evidence.results.length ? <p role="status">{t("collectionCatalogue.noMatches")}</p> : <fieldset className="space-y-2"><legend className="text-ui font-medium">{t("collectionCatalogue.choose")}</legend>{evidence.results.map(row => <label key={row.tmdbId} className="flex min-w-0 items-center gap-3 rounded-control border border-rule p-3"><input type="radio" name={inputId} checked={chosenId === row.tmdbId} disabled={pending} onChange={() => { setChosenId(row.tmdbId); setReviewed(null); setResolution(null); }} /><SearchArtwork url={row.posterUrl} /><span className="min-w-0 break-words"><strong className="block">{row.title}</strong><span className="text-meta">{row.filmCount === null ? t("collectionCatalogue.countUnknown") : t("collectionCatalogue.filmCount", { count: row.filmCount })}</span></span></label>)}</fieldset>}
      {evidence.moreResults !== "no" && <p>{t(evidence.moreResults === "yes" ? "collectionCatalogue.refine" : "collectionCatalogue.moreUnknown")}</p>}
    </>}
    {choice && <><p className="text-meta">{t("collectionCatalogue.createEffect")}</p><ReviewCheckbox checked={Boolean(choiceKey && reviewed === choiceKey)} disabled={!choiceKey || pending || uncertain && (resolution !== choiceKey || flow.data?.tmdbId !== choice.tmdbId)} onChange={checked => { if (!current() || !choiceKey) return; if (checked && uncertain && resolution === choiceKey && flow.data?.tmdbId === choice.tmdbId) settle(flowKey, flow.data.operationId, null); setReviewed(checked ? choiceKey : null); }} label={t("collectionCatalogue.reviewChoice", { title: choice.title })} /><Button type="button" variant="primary" disabled={!observe.mutationsAllowed || !choiceKey || reviewed !== choiceKey || Boolean(flow.data)} onClick={() => choiceKey && add.mutate({ operationId: createRequestId(), choiceKey, tmdbId: choice.tmdbId })}>{t("collectionCatalogue.create")}</Button></>}
    {pending && <p role="status">{t("collectionCatalogue.pending")}</p>}
    {uncertain && <p role="alert">{t("collectionCatalogue.uncertainCreate", { id: flow.data?.tmdbId ?? "" })}</p>}
    {flow.data?.stage === "complete" && flow.data.collectionId && <div className="flex flex-wrap gap-2"><Button type="button" onClick={() => flow.data?.collectionId && onCreated(flow.data.collectionId)}>{t("collectionCatalogue.openCreated")}</Button><Button type="button" variant="ghost" onClick={() => { if (current() && flow.data?.stage === "complete") { qc.setQueryData(flowKey, null); setChosenId(null); setReviewed(null); } }}>{t("collectionCatalogue.anotherChoice")}</Button></div>}
    {add.isError && !flow.data && <p role="alert">{t("collectionCatalogue.reviewRequired")}</p>}
    {!observe.mutationsAllowed && <p className="text-meta">{t("collectionCatalogue.observeBlocked")}</p>}
    {query && <Button type="button" variant="ghost" disabled={pending || search.isFetching} onClick={() => void refresh()}>{t("collectionCatalogue.refresh")}</Button>}
  </div>;
}
