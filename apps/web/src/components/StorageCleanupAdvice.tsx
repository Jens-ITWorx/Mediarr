import { useId, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { cleanupKnownEstimate, cleanupParams, cleanupRequest, readCleanupAdvice, readWeeklyCleanupAdvice, type CleanupAdvice, type CleanupCandidate, type CleanupRequest } from "../lib/cleanup-proposals.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { ChoiceInput, Button, FormField, QueryErrorState, StateChip, TextInput } from "./ui/index.js";

export function StorageCleanupAdvice() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedCleanupAdvice key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedCleanupAdvice({ scope }: { scope: readonly [string, boolean] }) {
  const base = useId(), qc = useQueryClient(), [target, setTarget] = useState(""), [age, setAge] = useState("180");
  const [request, setRequest] = useState<CleanupRequest | null>(null), [revision, setRevision] = useState(0);
  const parsed = cleanupRequest(target, age);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const load = (value: CleanupRequest) => { setRequest(value); setRevision(old => old + 1); };
  const query = useQuery({ queryKey: ["storage-cleanup-advice", ...scope, "admin", request, revision], enabled: request !== null, retry: false, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!request || !current()) throw new Error(t("cleanupAdvice.invalid"));
      const result = readCleanupAdvice(await api<unknown>(`/insights/storage/cleanup?${cleanupParams(request)}`, { signal }));
      signal.throwIfAborted();
      if (!current() || !result) throw new Error(t("cleanupAdvice.invalid"));
      return result;
    },
  });
  return <details className="mt-4 border-t border-rule pt-3">
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("cleanupAdvice.title")}</summary>
    <p className="mt-2 text-ui text-ink-3">{t("cleanupAdvice.intro")}</p>
    <WeeklyCleanup scope={scope} current={current} />
    <form className="mt-3 grid gap-3 sm:grid-cols-2" onSubmit={event => { event.preventDefault(); if (parsed && !query.isFetching) load(parsed); }}>
      <FormField label={t("cleanupAdvice.targetGiB")} htmlFor={`${base}-target`} hint={t("cleanupAdvice.targetHint")}><TextInput id={`${base}-target`} type="number" min="0.001" step="any" value={target} onChange={event => setTarget(event.target.value)} /></FormField>
      <FormField label={t("cleanupAdvice.age")} htmlFor={`${base}-age`}><TextInput id={`${base}-age`} type="number" min="30" max="3650" step="1" value={age} onChange={event => setAge(event.target.value)} /></FormField>
      <div className="sm:col-span-2"><Button type="submit" disabled={!parsed || query.isFetching}>{t(query.isFetching ? "cleanupAdvice.loading" : "cleanupAdvice.load")}</Button></div>
    </form>
    {!parsed && <p className="mt-2 text-meta text-danger">{t("cleanupAdvice.inputProblem")}</p>}
    {query.isFetching ? <p role="status" className="mt-3 text-meta">{t("cleanupAdvice.loading")}</p> : query.isError ? <QueryErrorState error={query.error} onRetry={() => void query.refetch()} code="CLEANUP-ADVICE" /> : request && query.isSuccess ? <CleanupAdviceResults key={`${query.data.generatedAt}:${revision}`} data={query.data} onCalculate={selectedIds => load({ ...request, manualSelection: true, selectedIds })} onNextPage={query.data.nextCursor ? () => load({ olderThanDays: request.olderThanDays, ...(request.targetBytes === undefined ? {} : { targetBytes: request.targetBytes }), cursor: query.data.nextCursor! }) : undefined} /> : null}
  </details>;
}
function WeeklyCleanup({ scope, current }: { scope: readonly [string, boolean]; current: () => boolean }) {
  const [requested, setRequested] = useState(false);
  const query = useInfiniteQuery({ queryKey: ["storage-cleanup-weekly", ...scope, "admin"], enabled: requested, initialPageParam: 0, maxPages: 100, retry: false, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal, pageParam }) => {
      if (!current()) throw new Error(t("cleanupAdvice.invalid"));
      const result = readWeeklyCleanupAdvice(await api<unknown>(`/insights/storage/cleanup/weekly?offset=${pageParam}`, { signal }), pageParam);
      signal.throwIfAborted(); if (!current() || !result) throw new Error(t("cleanupAdvice.invalid")); return result;
    }, getNextPageParam: page => page.available ? page.nextOffset ?? undefined : undefined,
  });
  const pages = query.isSuccess ? query.data.pages : [], first = pages[0], captured = first?.available ? first : null;
  const consistent = pages.every(page => page.available === first?.available && (!page.available || !captured || page.week === captured.week && page.observedAt === captured.observedAt));
  const candidates = [...new Map(pages.flatMap(page => page.candidates).map(row => [row.id, row])).values()], known = cleanupKnownEstimate(candidates);
  return <section className="mt-3 border-l-2 border-rule pl-3">
    <h4 className="text-ui font-medium">{t("cleanupAdvice.weeklyTitle")}</h4>
    <p className="mt-1 text-meta text-ink-3">{t("cleanupAdvice.weeklyScope")}</p>
    <div className="mt-2"><Button variant="ghost" disabled={query.isFetching} onClick={() => { if (requested) void query.refetch(); else setRequested(true); }}>{t(query.isFetching ? "cleanupAdvice.loading" : "cleanupAdvice.weeklyLoad")}</Button></div>
    {query.isError ? <QueryErrorState error={query.error} onRetry={() => void query.refetch()} code="WEEKLY-CLEANUP" /> : query.isSuccess && !consistent ? <p role="alert" className="mt-2 text-warning">{t("cleanupAdvice.weeklyChanged")}</p> : captured ? <div className="mt-2 grid gap-2">
      <p className="text-meta">{t("cleanupAdvice.weeklyAt", { week: formatDateTime(captured.week), at: formatDateTime(captured.observedAt), count: candidates.length, estimate: known === null ? t("cleanupAdvice.unknown") : formatBytes(known) })}</p>
      {(captured.incomplete || query.hasNextPage) && <p role="note" className="text-meta text-warning">{t("cleanupAdvice.weeklyPartial")}</p>}
      {candidates.length === 0 ? <p className="text-meta">{t("cleanupAdvice.empty")}</p> : <CleanupRows rows={candidates} />}
      {query.hasNextPage && <div><Button variant="ghost" disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>{t("cleanupAdvice.weeklyMore")}</Button></div>}
    </div> : query.isSuccess && first?.available === false ? <p className="mt-2 text-meta">{t("cleanupAdvice.weeklyUnavailable")}</p> : null}
  </section>;
}
export function CleanupAdviceResults({ data, onCalculate, onNextPage }: { data: CleanupAdvice; onCalculate?: (ids: string[]) => void; onNextPage?: (() => void) | undefined }) {
  const [limit, setLimit] = useState(25), [chosen, setChosen] = useState(() => new Set(data.selection.ids.slice(0, 100)));
  const dirty = chosen.size !== data.selection.ids.length || data.selection.ids.some(id => !chosen.has(id));
  return <div className="mt-3 grid gap-3 text-ui">
    <p role="status">{t("cleanupAdvice.summary", { count: data.candidates.length, at: formatDateTime(data.generatedAt) })}</p>
    {data.truncated && <p className="border-l-2 border-warning pl-3" role="note">{t("cleanupAdvice.truncated")}</p>}
    {data.skippedParents.length > 0 && <p role="note" className="text-meta text-warning">{t("cleanupAdvice.skipped", { count: data.skippedParents.length })}</p>}
    <p className="text-ink-3">{t("cleanupAdvice.noImmediate")}</p>
    {onCalculate && <><p className="text-meta">{t("cleanupAdvice.choose", { count: chosen.size })}</p><div className="flex flex-wrap gap-2"><Button onClick={() => onCalculate([...chosen])}>{t("cleanupAdvice.calculate")}</Button><Button variant="ghost" onClick={() => setChosen(new Set())}>{t("cleanupAdvice.clearSelection")}</Button><Button variant="ghost" onClick={() => setChosen(new Set(data.selection.ids.slice(0, 100)))}>{t("cleanupAdvice.restoreSelection")}</Button></div></>}
    {dirty ? <p role="status" className="text-meta text-warning">{t("cleanupAdvice.selectionPending")}</p> : <>
      <p className="text-meta">{t("cleanupAdvice.selectionTotals", { library: formatBytes(data.selection.libraryBytes), potential: formatBytes(data.selection.potentialDiskBytes) })}</p>
      {data.targetBytes !== null && <p>{t(data.selection.targetCoveredByEstimate ? "cleanupAdvice.targetMet" : "cleanupAdvice.targetUnmet", { target: formatBytes(data.targetBytes), estimate: formatBytes(data.selection.potentialDiskBytes) })}</p>}
    </>}
    {(data.selection.blockedIds.length > 0 || data.selection.unavailableIds.length > 0) && <p role="note" className="text-meta text-warning">{t("cleanupAdvice.selectionExcluded", { blocked: data.selection.blockedIds.length, unavailable: data.selection.unavailableIds.length })}</p>}
    {data.candidates.length === 0 ? <p>{t("cleanupAdvice.empty")}</p> : <CleanupRows rows={data.candidates.slice(0, limit)} chosen={onCalculate ? chosen : undefined} onToggle={onCalculate ? (id, checked) => setChosen(old => { const next = new Set(old); if (checked && next.size < 100) next.add(id); else if (!checked) next.delete(id); return next; }) : undefined} />}
    {limit < data.candidates.length && <div><Button variant="ghost" onClick={() => setLimit(value => value + 25)}>{t("cleanupAdvice.more")}</Button></div>}
    {onNextPage && <div><Button variant="ghost" onClick={onNextPage}>{t("cleanupAdvice.nextPage")}</Button></div>}
    <p role="note" className="text-meta text-ink-3">{t("cleanupAdvice.limitations")}</p>
  </div>;
}
function CleanupRows({ rows, chosen, onToggle }: { rows: CleanupCandidate[]; chosen?: Set<string> | undefined; onToggle?: ((id: string, checked: boolean) => void) | undefined }) {
  const RowLabel = chosen && onToggle ? "label" : "span";
  return <ol className="divide-y divide-rule">{rows.map(row => <li key={row.id} className="grid min-w-0 gap-1 py-3">
    <div className="flex flex-wrap items-center gap-2"><RowLabel className="flex min-h-11 min-w-0 items-center gap-2 break-words font-medium md:min-h-0">{chosen && onToggle && <ChoiceInput type="checkbox" checked={chosen.has(row.id)} disabled={!chosen.has(row.id) && chosen.size >= 100} onChange={event => onToggle(row.id, event.target.checked)} />}{row.source === "recycle" ? t("cleanupAdvice.recycledTitle") : row.source === "byte-duplicate" ? t("cleanupAdvice.duplicateTitle") : row.title}</RowLabel><StateChip tone="neutral">{t(row.source === "recycle" ? "cleanupAdvice.recycle" : row.source === "watched-old" ? "cleanupAdvice.watchedOld" : row.source === "redundant-representation" ? "cleanupAdvice.redundant" : "cleanupAdvice.duplicate")}</StateChip></div>
    <p className="text-meta">{t("cleanupAdvice.bytes", { library: formatBytes(row.libraryBytes), potential: row.potentialDiskBytes === null ? t("cleanupAdvice.unknown") : formatBytes(row.potentialDiskBytes) })}</p>
    {row.lastPlayedAt && <p className="text-meta text-ink-3">{t("cleanupAdvice.lastPlayed", { at: formatDateTime(row.lastPlayedAt) })}</p>}
    {row.review.kind === "library-deletion" ? <Link to={row.review.mediaKind === "movie" ? "/movie/$id" : "/series/$id"} params={{ id: row.review.identityId }} className="text-meta text-accent underline">{t("cleanupAdvice.reviewTitle")}</Link> : row.review.kind === "recycle-retention" ? <><p className="text-meta text-ink-3">{t("cleanupAdvice.retention", { at: formatDateTime(row.review.retentionUntil) })}</p><Link to="/storage" hash="recycle-bin" className="text-meta text-accent underline">{t("cleanupAdvice.reviewRecycle")}</Link></> : row.review.kind === "representation-retention" ? <Link to="/storage" hash="representation-retention" className="text-meta text-accent underline">{t("cleanupAdvice.reviewRepresentation")}</Link> : <><p className="text-meta text-ink-3">{t("cleanupAdvice.duplicateProof", { at: formatDateTime(row.review.recordedAt) })}</p><Link to={row.review.surface === "studio-generic" ? "/studio" : "/storage"} hash={row.review.surface === "studio-generic" ? "studio-integrity" : "duplicate-remediation"} className="text-meta text-accent underline">{t("cleanupAdvice.reviewDuplicate")}</Link></>}
  </li>)}</ol>;
}
