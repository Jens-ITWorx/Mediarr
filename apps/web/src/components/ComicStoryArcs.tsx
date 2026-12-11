import { failureText } from "../lib/connection.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isReadOnlyRole } from "../lib/read-only-role.js";
import { canOperate, isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { requireAcquisitionAuthority } from "../lib/acquisition-action-authority.js";
import { classifyAcquisitionResponse, hasAcquisitionRepeatFence, type AcquisitionSearchOutcome } from "../lib/acquisition-search.js";
import { requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { parseComicArc, parseComicArcList, comicArcSearchTargets, reviewComicArcSearch, runComicArcSearch,
  type ComicArcMember, type ComicArcSearchReview } from "../lib/comic-story-arcs.js";
import type { WantedBulkResult } from "../lib/wanted-bulk-search.js";
import { Button, EmptyState, PageHeader, StateChip, TextInput, type StateTone } from "./ui/index.js";
import { t } from "../i18n/messages.js";

const STATE: Record<ComicArcMember["state"], { label: string; tone: StateTone }> = {
  owned: { get label() { return t("comicStoryArcs.inLibrary"); }, tone: "success" },
  wanted: { get label() { return t("comicStoryArcs.wanted"); }, tone: "wanted" },
  not_followed: { get label() { return t("comicStoryArcs.notFollowed"); }, tone: "neutral" },
  not_in_library: { get label() { return t("comicStoryArcs.notInLibrary"); }, tone: "warning" },
  ambiguous: { get label() { return t("comicArcFlow.ambiguous"); }, tone: "warning" },
  needs_review: { get label() { return t("comicArcFlow.needsReview"); }, tone: "warning" },
};

/** "Series Title #12" per line, preserving cross-series reading order. */
export function parseArcMembers(text: string):
  | { ok: true; members: { seriesTitle: string; issueIdentifier: string }[] }
  | { ok: false; line: number } {
  const members: { seriesTitle: string; issueIdentifier: string }[] = [];
  const lines = text.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.lastIndexOf("#");
    const seriesTitle = at > 0 ? line.slice(0, at).trim() : "";
    const issueIdentifier = at > 0 ? line.slice(at + 1).trim() : "";
    if (!seriesTitle || seriesTitle.length > 300 || !issueIdentifier || issueIdentifier.length > 40 || members.length >= 500)
      return { ok: false, line: index + 1 };
    members.push({ seriesTitle, issueIdentifier });
  }
  return { ok: true, members };
}

function outcomeText(outcome: AcquisitionSearchOutcome): string {
  if (outcome.status === "grabbed") return t("comicArcFlow.outcomeSent");
  if (outcome.status === "no_match") return t("comicArcFlow.outcomeNoMatch");
  if (outcome.status === "deferred") return t("comicArcFlow.outcomeDeferred");
  return t("comicArcFlow.outcomeUncertain");
}

function ArcDetail({ id, scope, role, onDeleted, busy, onBusy }: {
  id: string; scope: readonly [string, boolean]; role: string;
  onDeleted: () => void; busy: boolean; onBusy: (value: boolean) => void;
}) {
  const qc = useQueryClient();
  const mode = useObserveMode();
  const alive = useRef(true);
  const run = useRef<{ stop: boolean; controller: AbortController } | null>(null);
  const submitted = useRef(false);
  const [confirm, setConfirm] = useState("");
  const [review, setReview] = useState<ComicArcSearchReview | null>(null);
  const [progress, setProgress] = useState<WantedBulkResult | null>(null);
  const [result, setResult] = useState<WantedBulkResult | null>(null);
  const [changed, setChanged] = useState(false);
  const individual = useIsMutating({ mutationKey: ["automatic-acquisition"] });
  useEffect(() => { alive.current = true; return () => { alive.current = false; if (run.current) { run.current.stop = true; run.current.controller.abort(); } }; }, []);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const key = ["comic-arc", id, ...scope, role];
  const read = async (signal?: AbortSignal) => {
    const value = parseComicArc(await api<unknown>(`/comics/arcs/${encodeURIComponent(id)}`, signal ? { signal } : {}), id);
    if (!value) throw new Error(t("comicArcFlow.invalidEvidence"));
    return value;
  };
  const arc = useQuery({ queryKey: key, queryFn: ({ signal }) => read(signal), retry: false });
  const settled = arc.isSuccess && !arc.isFetching;
  const history = useMutationState({ filters: { mutationKey: ["automatic-acquisition"] }, select: mutation => ({
    key: mutation.options.mutationKey, status: mutation.state.status, data: mutation.state.data,
  }) }).filter(entry => entry.key?.[2] === scope[0] && entry.key?.[3] === scope[1]);
  const fenced = new Set(history.filter(entry => entry.status === "pending" || hasAcquisitionRepeatFence([entry])).map(entry => String(entry.key?.[1])));
  const eligible = settled ? comicArcSearchTargets(arc.data).filter(target => !fenced.has(target.resourceRef)) : [];
  const canSearch = canOperate(role) && mode.mutationsAllowed && settled;
  const search = useMutation({
    mutationKey: ["comic-arc-search", id, ...scope], retry: false,
    mutationFn: async (snapshot: ComicArcSearchReview) => {
      if (!current() || !settled) throw new Error(t("comicArcFlow.reviewChanged"));
      requireAcquisitionAuthority(qc, scope);
      const token = { stop: false, controller: new AbortController() };
      run.current = token; onBusy(true); setChanged(false); setProgress({ requested: snapshot.targets.length, completed: 0, grabbed: 0, noMatch: 0, deferred: 0, failed: 0, failures: [], outcomes: [], retryable: [], remaining: snapshot.targets }); setResult(null); setReview(null);
      const permitted = () => {
        if (!current() || token.stop || (typeof navigator !== "undefined" && !navigator.onLine) ||
          (typeof document !== "undefined" && document.visibilityState === "hidden") ||
          qc.isMutating({ mutationKey: ["automatic-acquisition"] }) !== 0) return false;
        try { requireAcquisitionAuthority(qc, scope); return true; } catch { return false; }
      };
      return runComicArcSearch(snapshot, () => read(token.controller.signal), async target => {
        if (!permitted()) throw new Error(t("comicArcFlow.reviewChanged"));
        const mutationKey = ["automatic-acquisition", target.resourceRef, ...scope];
        const prior = qc.getMutationCache().findAll({ mutationKey, exact: true }).map(mutation => mutation.state);
        if (hasAcquisitionRepeatFence(prior) || prior.some(entry => entry.status === "pending")) throw new Error(t("comicArcFlow.reviewChanged"));
        // Use the same durable in-memory repeat fence as individual automatic search controls.
        const mutation = qc.getMutationCache().build(qc, {
          mutationKey, gcTime: Infinity, retry: false,
          mutationFn: () => {
            if (!current() || token.stop || qc.isMutating({ mutationKey: ["automatic-acquisition"] }) > 1) throw new Error(t("comicArcFlow.reviewChanged"));
            requireAcquisitionAuthority(qc, scope);
            return api<unknown>("/search/acquire", { method: "POST", body: JSON.stringify({ resourceRef: target.resourceRef }) });
          },
        });
        try { return await mutation.execute(undefined); }
        finally {
          void qc.invalidateQueries({ queryKey: ["attempts", target.resourceRef] });
          void qc.invalidateQueries({ queryKey: ["decisions", target.resourceRef] });
        }
      }, permitted, value => { if (current()) setProgress(value); });
    },
    onSuccess: value => { if (current()) { setResult(value.result); setProgress(null); setChanged(value.changed && !run.current?.stop); } },
    onSettled: async () => {
      submitted.current = false;
      onBusy(false);
      if (current()) { setReview(null); await qc.invalidateQueries({ queryKey: key, exact: true }); }
    },
  });
  const remove = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!current() || !settled || confirm.trim() !== arc.data.name) throw new Error(t("comicArcFlow.reviewChanged"));
      requireLibraryBatchAuthority(qc, scope, true);
      onBusy(true);
      return api(`/comics/arcs/${encodeURIComponent(id)}`, { method: "DELETE", body: JSON.stringify({ confirmationName: confirm.trim() }) });
    },
    onSuccess: () => { if (current()) { void qc.invalidateQueries({ queryKey: ["comic-arcs"] }); onDeleted(); } },
    onSettled: () => { submitted.current = false; onBusy(false); },
  });
  return <div className="mt-2 space-y-3">
    {(arc.isPending || arc.isFetching) && <p role="status">{t("comicArcFlow.checking")}</p>}
    {arc.isError && !arc.isFetching && <div role="alert"><p className="text-danger">{failureText(arc.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{arc.error.message}</pre></details><Button onClick={() => void arc.refetch()} disabled={busy}>{t("comicArcFlow.retry")}</Button></div>}
    {settled && <>
      <p className="text-ui text-ink-2">{t("comicStoryArcs.ofIssuesInTheLibrary", { owned: arc.data.members.filter(member => member.state === "owned").length, length: arc.data.members.length })}</p>
      <ol className="divide-y divide-rule border-y border-rule">
        {arc.data.members.map(member => <li key={member.position} className="flex flex-wrap items-center gap-3 py-2 text-ui">
          <span className="w-8 text-meta text-ink-3">{member.position + 1}</span>
          <span className="min-w-0 flex-1 break-words">{member.seriesId ? <Link to="/comics/$id" params={{ id: member.seriesId }} className="hover:text-accent">{member.seriesTitle}</Link> : member.seriesTitle} #{member.issueIdentifier}</span>
          <span className="min-w-0 max-w-full [&>span]:whitespace-normal"><StateChip tone={STATE[member.state].tone}>{STATE[member.state].label}</StateChip></span>
          {member.issueId && history.filter(entry => entry.key?.[1] === `comic-issue:${member.issueId}`).slice(-1).map(entry =>
            <span key={member.issueId} className="basis-full text-meta text-ink-3">{entry.status === "pending" ? t("comicArcFlow.checking") : entry.status === "error" ? t("comicArcFlow.outcomeUncertain") : outcomeText(classifyAcquisitionResponse(entry.data))}</span>)}
        </li>)}
      </ol>
      {/* SN103: a viewer sees the arc, not a dead search button */}
      {!isReadOnlyRole(role) && <><Button onClick={() => { if (canSearch && !busy && individual === 0) { setResult(null); setChanged(false); setReview(reviewComicArcSearch(arc.data, fenced)); } }} disabled={!canSearch || busy || individual > 0 || eligible.length === 0}>{t("comicArcFlow.reviewSearch")}</Button>
      {!canSearch && <p className="text-meta text-ink-3">{t("comicArcFlow.blocked")}</p>}</>}
      {eligible.length === 0 && <p className="text-meta text-ink-3">{t("comicArcFlow.noEligible")}</p>}
      {review && <div className="space-y-2 border border-rule p-3">
        <p>{t("comicArcFlow.reviewCount", { count: review.targets.length, total: eligible.length })}</p>
        <ol className="list-inside list-decimal text-meta">{review.targets.map(target => <li key={target.resourceRef}>{target.title}</li>)}</ol>
        <div className="flex flex-wrap gap-2"><Button variant="primary" disabled={!canSearch || busy || individual > 0 || review.targets.length === 0} onClick={() => { if (!submitted.current && !busy) { submitted.current = true; search.mutate(review); } }}>{t("comicArcFlow.startSearch", { count: review.targets.length })}</Button><Button disabled={busy} onClick={() => setReview(null)}>{t("comicArcFlow.cancelReview")}</Button></div>
      </div>}
      {role === "admin" && <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); if (!busy && !submitted.current) { submitted.current = true; remove.mutate(); } }}>
        <label className="flex flex-col text-meta text-ink-3">{t("comicStoryArcs.typeTheArcSName")}<TextInput value={confirm} disabled={busy} onChange={event => setConfirm(event.target.value)} /></label>
        <Button type="submit" variant="danger" disabled={confirm.trim() !== arc.data.name || busy || !mode.mutationsAllowed}>{t("comicStoryArcs.deleteArc")}</Button>
        {remove.isError && <p role="alert" className="basis-full text-danger">{remove.error.message}</p>}
      </form>}
    </>}
    {search.isPending && <div className="flex flex-wrap items-center gap-2" role="status"><span>{t("comicArcFlow.progress", { completed: progress?.completed ?? 0, requested: progress?.requested ?? 0 })}</span><Button onClick={() => { if (run.current) { run.current.stop = true; run.current.controller.abort(); } }}>{t("comicArcFlow.stop")}</Button></div>}
    {search.isError && <p role="alert" className="text-danger">{search.error.message}</p>}
    {changed && <p role="alert" className="text-danger">{t("comicArcFlow.reviewChanged")}</p>}
    {result && <div className="space-y-2 text-meta" role="status">
      <p>{t("comicArcFlow.summary", { grabbed: result.grabbed, noMatch: result.noMatch, deferred: result.deferred, failed: result.failed, remaining: result.remaining.length })}</p>
      <p>{t("comicArcFlow.runFinished")}</p>
      <ul>{result.outcomes.map(item => <li key={item.resourceRef}>{item.title}: {outcomeText(item.outcome)}{item.outcome.status === "failed" ? ` — ${item.outcome.message}` : ""}</li>)}{result.remaining.map(item => <li key={item.resourceRef}>{item.title}: {t("comicArcFlow.remaining")}</li>)}</ul>
    </div>}
  </div>;
}

/** Existing numbered crossover list plus bounded, reviewed canonical acquisition. */
export function ComicStoryArcs({ onLibrary }: { onLibrary: () => void }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (session.isError) return <div role="alert"><p>{session.error.message}</p><Button onClick={() => void session.refetch()}>{t("comicArcFlow.retry")}</Button></div>;
  if (!scope) return <p role="status">{t("comicArcFlow.checking")}</p>;
  return <ScopedComicStoryArcs key={JSON.stringify([...scope, session.data?.user.role])} scope={scope} role={session.data!.user.role} onLibrary={onLibrary} />;
}

function ScopedComicStoryArcs({ onLibrary, scope, role }: { onLibrary: () => void; scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient();
  const mode = useObserveMode();
  const alive = useRef(true);
  const submitted = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [membersText, setMembersText] = useState("");
  const arcs = useQuery({ queryKey: ["comic-arcs", ...scope, role], retry: false, queryFn: async ({ signal }) => {
    const parsed = parseComicArcList(await api<unknown>("/comics/arcs", { signal }));
    if (!parsed) throw new Error(t("comicArcFlow.invalidEvidence"));
    return parsed;
  } });
  const parsed = parseArcMembers(membersText);
  const create = useMutation({ retry: false, mutationFn: async () => {
    if (!current() || !parsed.ok || !parsed.members.length || !name.trim()) throw new Error(t("comicArcFlow.reviewChanged"));
    requireLibraryBatchAuthority(qc, scope, true);
    setBusy(true);
    const value = await api<unknown>("/comics/arcs", { method: "POST", body: JSON.stringify({ name: name.trim(), members: parsed.members }) });
    const responseId = value && typeof value === "object" && "id" in value && typeof value.id === "string" ? value.id : "";
    const created = parseComicArc(value, responseId);
    if (!created) throw new Error(t("comicArcFlow.invalidEvidence"));
    return created;
  }, onSuccess: arc => {
    if (!current()) return;
    setName(""); setMembersText(""); setOpen(arc.id); void qc.invalidateQueries({ queryKey: ["comic-arcs"] });
  }, onSettled: () => { submitted.current = false; if (current()) setBusy(false); } });
  const submit = (event: FormEvent) => { event.preventDefault(); if (!busy && !submitted.current) { submitted.current = true; create.mutate(); } };
  const settled = arcs.isSuccess && !arcs.isFetching;
  return <div className="mx-auto max-w-[1100px] px-3 pb-12 md:px-4">
    <PageHeader eyebrow={t("comicStoryArcs.comics")} title={t("comicStoryArcs.storyArcs")} subtitle={t("comicStoryArcs.eventsAndCrossoversAcrossSeries")} actions={<Button disabled={busy} onClick={onLibrary}>{t("comicStoryArcs.backToLibrary")}</Button>} />
    {(arcs.isPending || arcs.isFetching) && <p role="status">{t("comicArcFlow.checking")}</p>}
    {arcs.isError && !arcs.isFetching && <div role="alert"><p className="py-3 text-danger">{t("comicStoryArcs.storyArcsCouldNotBe", { message: arcs.error.message })}</p><Button disabled={busy} onClick={() => void arcs.refetch()}>{t("comicArcFlow.retry")}</Button></div>}
    {settled && arcs.data.length === 0 && <EmptyState title={t("comicStoryArcs.noStoryArcsYet")} description={t("comicStoryArcs.createOneBelowWithIts")} />}
    {settled && <ul className="mt-3 space-y-2">{arcs.data.map(arc => <li key={arc.id} className="rounded-panel border border-rule p-3">
      <Button variant="ghost" disabled={busy} aria-expanded={open === arc.id} onClick={() => setOpen(open === arc.id ? null : arc.id)} className="flex w-full items-center justify-between gap-3 text-left"><span className="font-medium">{arc.name}</span><span className="text-meta text-ink-3">{t("comicStoryArcs.issues", { members: arc.members })}</span></Button>
      {open === arc.id && <ArcDetail key={arc.id} id={arc.id} scope={scope} role={role} busy={busy} onBusy={value => { if (current()) setBusy(value); }} onDeleted={() => setOpen(null)} />}
    </li>)}</ul>}
    {role === "admin" && <form onSubmit={submit} className="mt-6 space-y-2 border-t border-rule pt-4">
      <h2 className="text-body font-medium">{t("comicStoryArcs.newStoryArc")}</h2>
      <label className="flex flex-col text-meta text-ink-2">{t("comicStoryArcs.name")}<TextInput value={name} maxLength={200} disabled={busy} onChange={event => setName(event.target.value)} /></label>
      <label className="flex flex-col text-meta text-ink-2">{t("comicStoryArcs.issuesInReadingOrderOne")}<textarea value={membersText} disabled={busy} rows={6} onChange={event => setMembersText(event.target.value)} aria-invalid={!parsed.ok} aria-describedby={parsed.ok ? undefined : "arc-members-error"} className="rounded-control border border-rule bg-canvas px-2 py-1 text-meta text-ink" placeholder={t("comicStoryArcs.saga1Saga2")} /></label>
      {!parsed.ok && <p id="arc-members-error" role="alert" className="text-meta text-danger">{t("comicStoryArcs.lineNeedsASeriesTitle", { line: parsed.line })}</p>}
      <Button type="submit" disabled={!name.trim() || !parsed.ok || !parsed.members.length || busy || !mode.mutationsAllowed}>{t("comicStoryArcs.createArc")}</Button>
      {create.isError && <p role="alert" className="text-danger">{create.error.message}</p>}
    </form>}
  </div>;
}
