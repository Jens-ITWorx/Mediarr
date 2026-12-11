import { createRequestId } from "../lib/request-id.js";
import type { SessionResponse } from "@mediarr/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import { readArchiveProfiles } from "../lib/profile-archive-flow.js";
import { claimMatrixFlow, configuredScoreSum, matrixFlowBlocked, matrixReceiptMatches, matrixSnapshot, parseMatrixScore, settleMatrixFlow, type MatrixApply, type MatrixCellDraft, type MatrixFlow, type MatrixSnapshot } from "../lib/format-score-matrix.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, TextInput } from "./ui/index.js";
import { ReviewCheckbox } from "./ReviewCheckbox.js";
import { DirtyFormActions } from "./DirtyFormActions.js";

export function FormatScoreMatrix({ disabled, onDraftChange }: { disabled: boolean; onDraftChange: (value: boolean) => void }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedMatrix key={JSON.stringify([...scope, "admin"])} scope={scope} disabled={disabled} onDraftChange={onDraftChange} />;
}
function ScopedMatrix({ scope, disabled, onDraftChange }: { scope: readonly [string, boolean]; disabled: boolean; onDraftChange: (value: boolean) => void }) {
  const qc = useQueryClient(), observe = useObserveMode(), prefix = ["policy-profiles", "format-score-matrix", ...scope, "admin"] as const;
  const flowKey = ["format-score-matrix-flow", ...scope, "admin"] as const;
  const tracking = useQuery<MatrixFlow | null>({ queryKey: flowKey, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const flow = tracking.data, blocked = matrixFlowBlocked(flow), pending = flow?.stage === "preflight" || flow?.stage === "issued";
  const [open, setOpen] = useState(!!flow), [selected, setSelected] = useState<string[]>(() => flow?.request.profiles.map(profile => profile.id) ?? []);
  const [request, setRequest] = useState<{ ids: string[]; generation: number; resetOperationId?: string } | null>(null), [pageIndex, setPageIndex] = useState(0);
  const [draft, setDraft] = useState<MatrixCellDraft[]>([]), [reviewed, setReviewed] = useState<MatrixApply | null>(null), [message, setMessage] = useState<string | null>(null);
  const [resetReady, setResetReady] = useState<string | null>(null);
  const generation = useRef(0), alive = useRef(true), baselineRef = useRef<MatrixSnapshot | undefined>(undefined), preflight = useRef<{ controller: AbortController; operationId: string; issued: boolean } | null>(null);
  const pageRows = useRef(new Map<number, string[]>());
  const live = useRef({ disabled, open }); live.current = { disabled, open };
  const changed = draft.length > 0;
  useLayoutEffect(() => { alive.current = true; return () => {
    alive.current = false; generation.current++; const pending = preflight.current;
    if (pending && !pending.issued) { pending.controller.abort(); qc.setQueryData<MatrixFlow | null>(flowKey, old => settleMatrixFlow(old, pending.operationId, null)); }
    onDraftChange(false);
  }; }, []);
  useLayoutEffect(() => { onDraftChange(changed || blocked); }, [changed, blocked, onDraftChange]);
  useConfigurationNavigationGuard(changed || flow?.stage === "uncertain", flow?.stage === "issued", t("scoreMatrix.leave"));
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const catalog = useQuery({ queryKey: [...prefix, "catalog"], enabled: open, retry: false, staleTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("scoreMatrix.stale"));
      const profiles = readArchiveProfiles(await api<unknown>("/policy/profiles", { signal })); signal.throwIfAborted();
      if (!current() || !profiles) throw new Error(t("scoreMatrix.invalid")); return profiles;
    },
  });
  const snapshotPath = (ids: readonly string[], offset: number, expectedCatalogRevision?: string) => {
    const params = new URLSearchParams({ profileIds: JSON.stringify(ids), offset: String(offset), limit: "50" });
    if (expectedCatalogRevision) params.set("expectedCatalogRevision", expectedCatalogRevision);
    return `/policy/format-score-matrix?${params}`;
  };
  const query = useInfiniteQuery({ queryKey: [...prefix, "snapshot", request], enabled: open && request !== null, initialPageParam: 0, retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal, pageParam }) => {
      const ticket = request!;
      if (!current() || ticket.generation !== generation.current) throw new Error(t("scoreMatrix.stale"));
      const baseline = baselineRef.current;
      const value = await api<unknown>(snapshotPath(ticket.ids, pageParam, baseline?.catalogRevision), { signal }); signal.throwIfAborted();
      const next = matrixSnapshot(value, ticket.ids, pageParam, baseline);
      if (!current() || ticket.generation !== generation.current || !next) throw new Error(t("scoreMatrix.stale"));
      const earlierRows = new Set([...pageRows.current.entries()].filter(([offset]) => offset !== pageParam).flatMap(([, ids]) => ids));
      if (next.rows.some(row => earlierRows.has(row.id))) throw new Error(t("scoreMatrix.invalid"));
      pageRows.current.set(pageParam, next.rows.map(row => row.id));
      if (pageParam === 0) baselineRef.current = next;
      return next;
    }, getNextPageParam: last => last.paging.hasMore ? last.paging.offset + last.rows.length : undefined,
  });
  const pages = query.data?.pages ?? [], baseline = pages[0], page = pages[pageIndex];
  const selectionMatches = !!request && request.ids.length === selected.length && request.ids.every((id, index) => id === selected[index]);
  const visible = selectionMatches && current() && query.isSuccess && !query.isRefetching && !query.isError;
  const allRows = pages.flatMap(value => value.rows), allComplete = pages.length > 0 && !pages[pages.length - 1]!.paging.hasMore;
  const profileOrder = request?.ids.flatMap(id => { const profile = baseline?.profiles.find(value => value.id === id); return profile ? [profile] : []; }) ?? [];
  const cellIndex = new Map<string, Map<string, MatrixSnapshot["profiles"][number]["cells"][number]>>();
  for (const value of pages) for (const profile of value.profiles) { let cells = cellIndex.get(profile.id); if (!cells) { cells = new Map(); cellIndex.set(profile.id, cells); } for (const cell of profile.cells) cells.set(cell.formatId, cell); }
  const draftIndex = new Map<string, Map<string, MatrixCellDraft>>();
  for (const cell of draft) { let cells = draftIndex.get(cell.profileId); if (!cells) { cells = new Map(); draftIndex.set(cell.profileId, cells); } cells.set(cell.formatId, cell); }
  const beforeCell = (profileId: string, formatId: string) => cellIndex.get(profileId)?.get(formatId);
  const draftFor = (profileId: string, formatId: string) => draftIndex.get(profileId)?.get(formatId);
  const immutable = disabled || blocked || query.isFetching || !visible || !observe.mutationsAllowed;
  const edit = (profileId: string, formatId: string, value: string | null) => {
    if (!current() || immutable || matrixFlowBlocked(qc.getQueryData<MatrixFlow | null>(flowKey))) return;
    const before = beforeCell(profileId, formatId), row = allRows.find(row => row.id === formatId);
    if (!before || !row || (value === null && !(row.kind === "missing" && before.present === true)) || (value !== null && row.kind !== "registered")) return;
    setReviewed(null); setMessage(null);
    setDraft(old => {
      const others = old.filter(cell => cell.profileId !== profileId || cell.formatId !== formatId);
      return value !== null && parseMatrixScore(value) !== null && parseMatrixScore(value) === before.score ? others : [...others, { profileId, formatId, value }];
    });
  };
  const total = (profile: MatrixSnapshot["profiles"][number]) => {
    const edits = draft.filter(cell => cell.profileId === profile.id);
    if (!edits.length) return profile.configuredTotal;
    if (allComplete) {
      const scores: Record<string, unknown> = Object.create(null);
      for (const value of pages) for (const cell of value.profiles.find(row => row.id === profile.id)?.cells ?? []) {
        if (cell.present === null) return null;
        if (cell.present) scores[cell.formatId] = cell.score;
      }
      for (const cell of edits) { if (cell.value === null) delete scores[cell.formatId]; else { const value = parseMatrixScore(cell.value); if (value === null) return null; scores[cell.formatId] = value; } }
      return configuredScoreSum(scores);
    }
    if (profile.configuredTotal === null) return null;
    let sum = profile.configuredTotal;
    for (const cell of edits) {
      const before = beforeCell(profile.id, cell.formatId)?.score, next = cell.value === null ? 0 : parseMatrixScore(cell.value);
      if (before === null || before === undefined || next === null) return null; sum += next - before;
    }
    return Number.isFinite(sum) ? sum : null;
  };
  const safeDraft = (() => {
    if (!baseline || !visible || !changed || draft.length > 256 || draft.some(cell => cell.value !== null && parseMatrixScore(cell.value) === null)) return false;
    return profileOrder.every(profile => {
      const deleted = draft.filter(cell => cell.profileId === profile.id && cell.value === null).length;
      if (deleted !== profile.invalidFormatCount) return false;
      if (!profile.invalidWeights) return true;
      if (!allComplete || allRows.length === 0) return false;
      return pages.every(value => value.profiles.find(row => row.id === profile.id)!.cells.every(cell => cell.present !== null && !(cell.present && cell.score === null && !draftFor(profile.id, cell.formatId))));
    });
  })();
  const load = () => {
    if (!current() || disabled || pending || changed || selected.length < 1 || selected.length > 5 || (blocked && flow?.stage !== "uncertain")) return;
    baselineRef.current = undefined; pageRows.current.clear(); setReviewed(null); setDraft([]); setMessage(null); setPageIndex(0); setResetReady(null);
    setRequest({ ids: [...selected], generation: ++generation.current, ...(flow?.stage === "uncertain" ? { resetOperationId: flow.operationId } : {}) });
  };
  useEffect(() => {
    if (request?.resetOperationId && visible && baseline && request.generation === generation.current) setResetReady(request.resetOperationId);
  }, [request, visible, baseline]);
  const acceptFresh = () => {
    if (!current() || !request || !baseline || !visible || query.isFetching || !flow || flow.stage !== "uncertain" || resetReady !== flow.operationId || request.resetOperationId !== flow.operationId) return;
    qc.setQueryData<MatrixFlow | null>(flowKey, old => old?.operationId === flow.operationId && old.stage === "uncertain" ? null : old); setResetReady(null); setMessage(null);
  };
  const review = () => {
    if (!current() || immutable || matrixFlowBlocked(qc.getQueryData<MatrixFlow | null>(flowKey)) || !safeDraft || !baseline) return;
    setReviewed({ operationId: createRequestId(), expectedCatalogRevision: baseline.catalogRevision, profiles: profileOrder.map(profile => ({ id: profile.id, expectedUpdatedAt: profile.updatedAt, expectedRevision: profile.revision, cells: draft.filter(cell => cell.profileId === profile.id).map(cell => ({ formatId: cell.formatId, score: cell.value === null ? null : parseMatrixScore(cell.value)! })) })) });
  };
  const apply = async () => {
    if (!current() || live.current.disabled || !observe.mutationsAllowed || !reviewed || !safeDraft || blocked || !baseline) return;
    const ticket = structuredClone(reviewed), turn = generation.current; let claimed = false;
    if (!qc.getQueryState(flowKey)) return;
    qc.setQueryData<MatrixFlow | null>(flowKey, old => { if (old === undefined) return undefined; const next = claimMatrixFlow(old, ticket); if (!next) return old; claimed = true; return next; });
    if (!claimed) return;
    const operation = { controller: new AbortController(), operationId: ticket.operationId, issued: false }; preflight.current = operation; setMessage(null);
    const settle = (stage: MatrixFlow["stage"] | null) => qc.setQueryData<MatrixFlow | null>(flowKey, old => settleMatrixFlow(old, ticket.operationId, stage));
    try {
      const [actor, mode, runtime, value] = await Promise.all([api<SessionResponse | null>("/auth/session", { signal: operation.controller.signal }), api<{ observe?: unknown }>("/operations/observe", { signal: operation.controller.signal }), api<{ semantics?: { mode?: unknown } }>("/operations/mode", { signal: operation.controller.signal }), api<unknown>(snapshotPath(request!.ids, 0, ticket.expectedCatalogRevision), { signal: operation.controller.signal })]);
      operation.controller.signal.throwIfAborted();
      const actorScope = mixedReadScope(actor), fresh = matrixSnapshot(value, request!.ids, 0, baseline);
      if (!current() || live.current.disabled || turn !== generation.current || !actorScope || actorScope[0] !== scope[0] || actorScope[1] !== scope[1] || actor?.user?.role !== "admin" || mode?.observe !== false || runtime?.semantics?.mode !== "normal" || !fresh || qc.getQueryData<MatrixFlow | null>(flowKey)?.operationId !== ticket.operationId) throw new Error(t("scoreMatrix.stale"));
      operation.issued = true; settle("issued");
      const receipt = await api<unknown>("/policy/format-score-matrix", { method: "PUT", body: JSON.stringify(ticket) });
      if (!matrixReceiptMatches(receipt, ticket)) throw new Error(t("scoreMatrix.uncertain"));
      const owned = qc.getQueryData<MatrixFlow | null>(flowKey);
      if (owned?.operationId !== ticket.operationId || owned.stage !== "issued") return;
      settle("saved");
      if (current() && turn === generation.current) { setDraft([]); setReviewed(null); baselineRef.current = undefined; pageRows.current.clear(); setPageIndex(0); setRequest({ ids: [...request!.ids], generation: ++generation.current }); }
    } catch (error) {
      const owned = qc.getQueryData<MatrixFlow | null>(flowKey)?.operationId === ticket.operationId;
      settle(operation.issued ? "uncertain" : null);
      if (owned && current() && turn === generation.current) { if (operation.issued) { setDraft([]); setReviewed(null); } setMessage(operation.issued ? t("scoreMatrix.uncertain") : error instanceof Error ? error.message : t("scoreMatrix.stale")); }
    } finally { if (preflight.current === operation) preflight.current = null; }
  };
  const nextPagePending = useRef(false);
  const refreshed = useRef(new Set<string>());
  useEffect(() => {
    if (!flow || flow.stage !== "saved" || !current() || refreshed.current.has(flow.operationId)) return;
    refreshed.current.add(flow.operationId); const turn = generation.current;
    void qc.invalidateQueries({ queryKey: ["policy-profiles"] }, { throwOnError: true }).catch(() => { if (current() && generation.current === turn) setMessage(t("scoreMatrix.refreshFailed")); });
  }, [flow?.operationId, flow?.stage, qc]);
  const score = (value: number | null) => value === null ? t("scoreMatrix.unknown") : String(value);
  const discard = () => { if (!pending && !blocked && !matrixFlowBlocked(qc.getQueryData<MatrixFlow | null>(flowKey))) { setDraft([]); setReviewed(null); setMessage(null); } };
  return <details open={open} className="mb-4 min-w-0 rounded-control border border-rule p-3" onToggle={event => { const next = event.currentTarget.open; setOpen(next); if (!next) { const operation = preflight.current; if (operation && !operation.issued) operation.controller.abort(); void qc.cancelQueries({ queryKey: prefix }); } }}>
    <summary className="cursor-pointer text-ui font-medium">{t("scoreMatrix.title")}</summary>
    <div className="mt-3 min-w-0 space-y-3">
      <p className="text-meta text-ink-3">{t("scoreMatrix.description")}</p>
      {message && <p role="alert">{message}</p>}
      {pending && <p role="status">{t("scoreMatrix.pending")}</p>}
      {flow?.stage === "saved" && <p role="status">{t("scoreMatrix.saved")}</p>}
      {flow?.stage === "uncertain" && <><p role="alert">{t("scoreMatrix.uncertain")}</p><p>{t("scoreMatrix.heldProposal", { count: flow.request.profiles.reduce((sum, profile) => sum + profile.cells.length, 0) })}</p></>}
      {catalog.isError ? <QueryErrorState error={catalog.error} onRetry={() => void catalog.refetch()} code="SCORE-MATRIX-CATALOG" /> : catalog.isPending || catalog.isFetching ? <p role="status">{t("scoreMatrix.loading")}</p> : <fieldset disabled={disabled || changed || blocked} className="space-y-2"><legend>{t("scoreMatrix.choose")}</legend>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{catalog.data.map(profile => <ReviewCheckbox key={profile.id} label={`${profile.name}${profile.archivedAt ? ` · ${t("profileCompare.archived")}` : ""} (${profile.id})`} checked={selected.includes(profile.id)} disabled={!selected.includes(profile.id) && selected.length >= 5} onChange={checked => { if (current() && !disabled && !changed && !blocked) setSelected(old => checked ? [...new Set([...old, profile.id])].slice(0, 5) : old.filter(id => id !== profile.id)); }} />)}</div>
      </fieldset>}
      <Button disabled={disabled || changed || pending || selected.length === 0 || (blocked && flow?.stage !== "uncertain")} onClick={load}>{t(flow?.stage === "uncertain" ? "scoreMatrix.readCurrent" : "scoreMatrix.load")}</Button>
      {flow?.stage === "uncertain" && resetReady === flow.operationId && visible && <Button disabled={query.isFetching || disabled} onClick={acceptFresh}>{t("scoreMatrix.acceptFresh")}</Button>}
      {request && !selectionMatches && <p role="status">{t("scoreMatrix.selectionChanged")}</p>}
      {request && selectionMatches && (query.isError ? <QueryErrorState error={query.error} onRetry={() => { if (current()) void query.refetch(); }} code="SCORE-MATRIX" /> : !visible ? <p role="status">{t("scoreMatrix.loading")}</p> : page && <>
        <p className="text-meta">{t("scoreMatrix.page", { first: page.rows.length ? page.paging.offset + 1 : 0, last: page.paging.offset + page.rows.length, total: page.paging.total })}</p>
        {page.rows.length === 0 ? <p>{t("scoreMatrix.empty")}</p> : <div className="max-w-full overflow-x-auto" tabIndex={0} role="region" aria-label={t("scoreMatrix.tableRegion")}><table className="w-full border-collapse text-meta"><caption className="p-2 text-left text-ink-3">{t("scoreMatrix.totalHint")}</caption><thead><tr><th scope="col" className="min-w-48 p-2 text-left">{t("scoreMatrix.format")}</th>{profileOrder.map(profile => <th key={profile.id} scope="col" className="min-w-40 p-2 text-left"><span className="break-words">{profile.name}</span><span className="block font-normal">{t("scoreMatrix.total", { value: score(total(profile)) })}</span></th>)}</tr></thead><tbody>{page.rows.map(row => <tr key={row.id} className="border-t border-rule"><th scope="row" className="p-2 text-left font-normal"><span className="break-words">{row.name ?? t("scoreMatrix.missing", { id: JSON.stringify(row.id) })}</span>{row.kind === "missing" && <span className="block text-warning">{t("scoreMatrix.missingHint")}</span>}</th>{profileOrder.map(profile => {
          const cell = beforeCell(profile.id, row.id)!, edited = draftFor(profile.id, row.id), label = t("scoreMatrix.cell", { format: row.name ?? JSON.stringify(row.id), profile: profile.name });
          return <td key={profile.id} className="p-2">{row.kind === "registered" && cell.present !== null ? <><TextInput aria-label={label} inputMode="decimal" maxLength={64} disabled={immutable} value={edited?.value ?? (cell.score === null ? "" : String(cell.score))} onChange={event => edit(profile.id, row.id, event.target.value)} />{edited?.value !== null && edited?.value !== undefined && parseMatrixScore(edited.value) === null && <p role="alert">{t("scoreMatrix.invalidCell")}</p>}{cell.score === null && <p>{t("scoreMatrix.unknown")}</p>}</> : <><p>{score(cell.score)}</p>{row.kind === "missing" && cell.present === true && <ReviewCheckbox disabled={immutable} checked={edited?.value === null} label={t("scoreMatrix.removeNamed", { id: JSON.stringify(row.id), profile: profile.name })} onChange={remove => { if (!current() || immutable || matrixFlowBlocked(qc.getQueryData<MatrixFlow | null>(flowKey))) return; if (!remove) { setDraft(old => old.filter(value => value.profileId !== profile.id || value.formatId !== row.id)); setReviewed(null); } else edit(profile.id, row.id, null); }} />}</>}</td>;
        })}</tr>)}</tbody></table></div>}
        <div className="flex flex-wrap gap-2"><Button disabled={query.isFetching || pageIndex === 0} onClick={() => setPageIndex(index => index - 1)}>{t("scoreMatrix.previous")}</Button><Button disabled={query.isFetching || (!query.hasNextPage && pageIndex >= pages.length - 1)} onClick={() => { if (pageIndex < pages.length - 1) setPageIndex(index => index + 1); else if (!nextPagePending.current) { nextPagePending.current = true; const turn = generation.current; void query.fetchNextPage().then(result => { if (current() && generation.current === turn && result.isSuccess && !result.isFetchNextPageError) setPageIndex(index => index + 1); }).catch(() => { /* QueryErrorState owns the read failure. */ }).finally(() => { nextPagePending.current = false; }); } }}>{t("scoreMatrix.next")}</Button></div>
        {profileOrder.some(profile => profile.invalidWeights || (profile.invalidFormatCount ?? 0) > 0) && <p className="text-meta text-warning">{t("scoreMatrix.repairHint")}</p>}
        <p role="status">{t("scoreMatrix.changed", { count: draft.length })}</p>
        {draft.length > 256 && <p role="alert">{t("scoreMatrix.limit")}</p>}
        {reviewed && <section className="space-y-2 rounded-control border border-rule p-3"><h3>{t("scoreMatrix.reviewTitle")}</h3><p>{t("scoreMatrix.reviewHint")}</p><ul>{reviewed.profiles.flatMap(profile => profile.cells.map(cell => <li key={`${profile.id}:${cell.formatId}`} className="break-words">{profileOrder.find(row => row.id === profile.id)?.name ?? profile.id} · {allRows.find(row => row.id === cell.formatId)?.name ?? JSON.stringify(cell.formatId)}: {score(beforeCell(profile.id, cell.formatId)?.score ?? null)} → {cell.score === null ? t("scoreMatrix.remove") : score(cell.score)}</li>))}</ul></section>}

      </>)}
        <DirtyFormActions dirty={changed || flow?.stage === "uncertain"} busy={pending} label={t("scoreMatrix.title")} {...(!blocked ? { onCancel: discard } : {})} className="flex flex-wrap gap-2">
          <Button disabled={immutable || !safeDraft} onClick={review}>{t("scoreMatrix.review")}</Button>
          {reviewed && <Button variant="primary" disabled={immutable || !safeDraft} onClick={() => void apply()}>{t("scoreMatrix.save")}</Button>}
        </DirtyFormActions>
    </div>
  </details>;
}
