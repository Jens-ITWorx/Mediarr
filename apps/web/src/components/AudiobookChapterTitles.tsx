import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { isChapterTitleSave, readChapterTitleProposal, type ChapterTitleBaseline, type ChapterTitleProposal, type ChapterTitleSave } from "../lib/audiobook-chapter-titles.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SelectInput } from "./ui/index.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
type Props = { editionId: string; representations: readonly { key: string; label: string }[]; chapters: readonly ChapterTitleBaseline[]; readReady: boolean; manualEditing: boolean; onRefresh: () => Promise<unknown>; onPendingChange?: (pending: boolean) => void };
export function AudiobookChapterTitles(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ChapterTitleReview key={JSON.stringify([props.editionId, ...scope])} {...props} readReady={props.readReady && session.fetchStatus === "idle"} scope={scope} />;
}
function ChapterTitleReview({ editionId, representations, chapters, readReady, manualEditing, onRefresh, onPendingChange, scope }: Props & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), observe = useObserveMode(), write = useSettingsWrite(`audiobook-chapter-titles:${editionId}`);
  const [selected, setSelected] = useState<string | null>(null), [reading, setReading] = useState(false), [error, setError] = useState<unknown>(null), [expired, setExpired] = useState(false), [page, setPage] = useState(0);
  const [proposal, setProposal] = useState<Omit<ChapterTitleProposal, "previewToken"> | null>(null);
  const receipt = useRef<string | null>(null), controller = useRef<AbortController | null>(null), alive = useRef(true), readLatch = useRef(false);
  const pending = useRef<{ previewToken: string; expectedRevision: string } | null>(null);
  const validRepresentations = representations.filter(row => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(row.key));
  const representationId = selected ?? (validRepresentations.length === 1 ? validRepresentations[0]!.key : "");
  const currentRep = useRef(representationId); currentRep.current = representationId;
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryState(["session"])?.fetchStatus === "idle" && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const sourceReady = () => {
    const editionState = qc.getQueryState(["audiobook", editionId]), repState = qc.getQueryState(["audiobook-reps", editionId]);
    const edition = qc.getQueryData<{ edition: { identityId: string } }>(["audiobook", editionId]), reps = qc.getQueryData<{ representations: { key: string }[] }>(["audiobook-reps", editionId]);
    return current() && readReady && !manualEditing && editionState?.status === "success" && editionState.fetchStatus === "idle" && !editionState.isInvalidated && repState?.status === "success" && repState.fetchStatus === "idle" && !repState.isInvalidated && edition?.edition.identityId === editionId && reps?.representations.some(row => row.key === currentRep.current);
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); receipt.current = null; }; }, []);
  useEffect(() => { if (!proposal?.expiresAt) return; const timer = setTimeout(() => { receipt.current = null; setExpired(true); }, Math.max(0, Date.parse(proposal.expiresAt) - Date.now())); return () => clearTimeout(timer); }, [proposal?.expiresAt]);
  const clear = () => { receipt.current = null; setProposal(null); setExpired(false); setPage(0); };
  const read = async () => {
    if (!sourceReady() || readLatch.current || write.pending) return;
    controller.current?.abort(); const request = new AbortController(), chosen = representationId; controller.current = request; readLatch.current = true; setReading(true); setError(null); clear();
    try {
      const result = readChapterTitleProposal(await api<unknown>(`/audiobooks/${encodeURIComponent(editionId)}/chapter-title-proposal?representationId=${encodeURIComponent(chosen)}`, { signal: request.signal }), editionId, chosen);
      request.signal.throwIfAborted(); if (!current() || currentRep.current !== chosen) return; if (!sourceReady() || !result) throw new Error();
      const { previewToken, ...view } = result; receipt.current = previewToken; setProposal(view);
    } catch (failure) { if (!request.signal.aborted && current()) setError(failure); }
    finally { if (controller.current === request) { readLatch.current = false; if (alive.current) setReading(false); } }
  };
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !sourceReady() || !proposal || proposal.status !== "ready" || expired || !proposal.expiresAt || Date.parse(proposal.expiresAt) <= Date.now() || proposal.representationId !== representationId || !observe.mutationsAllowed || !proposal.changes.every(change => chapters.some(chapter => chapter.idx === change.idx && chapter.title === change.from))) throw new Error();
    return write.request(`/audiobooks/${encodeURIComponent(editionId)}/chapter-titles`, { method: "PUT", body: JSON.stringify(payload) }, (value): value is ChapterTitleSave => isChapterTitleSave(value, proposal, chapters));
  }, onSuccess: () => { if (current()) { clear(); void onRefresh(); void qc.invalidateQueries({ queryKey: ["audiobook-chapter-snapshot", editionId] }); } }, onError: failure => { if (current()) { receipt.current = null; setExpired(true); setError(failure); if (failure instanceof ApiRequestError && failure.status === 409) void onRefresh(); } } });
  const pendingWrite = save.isPending || write.pending || write.uncertain;
  useEffect(() => { onPendingChange?.(pendingWrite); }, [pendingWrite, onPendingChange]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);
  const busy = reading || pendingWrite, fresh = readReady && !manualEditing && proposal?.representationId === representationId;
  const fromCurrent = proposal?.changes.every(change => chapters.some(chapter => chapter.idx === change.idx && chapter.title === change.from)) === true;
  const canSave = fresh && proposal?.status === "ready" && fromCurrent && !expired && !!receipt.current && !!proposal.expiresAt && Date.parse(proposal.expiresAt) > Date.now() && observe.mutationsAllowed && write.readReady && !busy;
  return <details className="mt-4 rounded-control border border-rule p-3">
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-8">{t("chapterTitles.title")}</summary>
    <p className="my-2 max-w-prose text-meta text-ink-3">{t("chapterTitles.scope")}</p>
    {!readReady && <p role="status" className="text-meta text-warning">{t("chapterTitles.readRequired")}</p>}
    {manualEditing && <p role="status" className="text-meta text-warning">{t("chapterTitles.manualEditing")}</p>}
    <label htmlFor={`${base}-representation`} className="grid gap-1 text-meta">{t("chapterTitles.representation")}<SelectInput id={`${base}-representation`} disabled={!readReady || busy || manualEditing} value={representationId} onChange={event => { controller.current?.abort(); readLatch.current = false; setReading(false); setSelected(event.target.value); clear(); setError(null); save.reset(); }}><option value="">{t("chapterTitles.choose")}</option>{representationId && !validRepresentations.some(row => row.key === representationId) && <option value={representationId} disabled>{t("chapterTitles.unavailable")}</option>}{readReady && validRepresentations.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</SelectInput></label>
    <div className="mt-2 flex flex-wrap gap-2"><Button variant="secondary" disabled={!readReady || busy || manualEditing || !validRepresentations.some(row => row.key === representationId)} onClick={() => void read()}>{t(reading ? "chapterTitles.reading" : "chapterTitles.preview")}</Button><Button variant="ghost" disabled={busy} onClick={() => { receipt.current = null; setExpired(true); void onRefresh(); }}>{t("chapterTitles.reload")}</Button></div>
    {fresh && proposal && <div className="mt-3 space-y-2 text-meta"><p role="status" className={proposal.status === "ready" ? "text-ink-2" : "text-ink-3"}>{t(`chapterTitles.status.${proposal.status}`)}</p>
      {proposal.status === "needs_analysis" && <p><a className="underline text-accent" href="#audiobook-audio-analysis">{t("chapterTitles.analysis")}</a> {t("chapterTitles.analysisLimit")}</p>}
      {proposal.changes.length > 0 && <><p>{t("chapterTitles.count", { count: formatNumber(proposal.changes.length), from: formatNumber(page * 50 + 1), to: formatNumber(Math.min((page + 1) * 50, proposal.changes.length)) })}</p><div className="overflow-x-auto"><table className="w-full text-left text-meta"><thead><tr className="border-b border-rule"><th scope="col" className="py-2 pr-3">{t("chapterTitles.chapter")}</th><th scope="col" className="py-2 pr-3">{t("chapterTitles.before")}</th><th scope="col" className="py-2">{t("chapterTitles.after")}</th></tr></thead><tbody>{proposal.changes.slice(page * 50, (page + 1) * 50).map(change => <tr key={change.idx} className="border-b border-rule"><th scope="row" className="py-2 pr-3 font-medium">{formatNumber(change.idx + 1)}<span className="block text-ink-3">{t("chapterTitles.part", { number: change.partNumber, disc: change.discNumber ?? "—" })}</span></th><td className="max-w-64 break-words py-2 pr-3">{change.from}</td><td className="max-w-64 break-words py-2">{change.title}</td></tr>)}</tbody></table></div><div className="flex flex-wrap gap-2"><Button variant="ghost" disabled={page === 0 || busy} onClick={() => setPage(value => value - 1)}>{t("chapterTitles.previous")}</Button><Button variant="ghost" disabled={(page + 1) * 50 >= proposal.changes.length || busy} onClick={() => setPage(value => value + 1)}>{t("chapterTitles.next")}</Button></div></>}
      {proposal.reasonCodes.length > 0 && <details className="text-ink-3"><summary className="min-h-11 cursor-pointer md:min-h-8">{t("pageCrash.details")}</summary><ul className="list-inside list-disc break-words">{proposal.reasonCodes.map(code => <li key={code}>{code}</li>)}</ul></details>}
      {proposal.expiresAt && <p className="text-ink-3">{t("chapterTitles.expires", { date: formatDateTime(proposal.expiresAt) })}</p>}
      {(expired || !fromCurrent) && <p className="text-warning">{t("chapterTitles.stale")}</p>}
    </div>}
    <Button className="mt-3" disabled={!canSave} onClick={() => { if (canSave && receipt.current && proposal) { pending.current = { previewToken: receipt.current, expectedRevision: proposal.expectedRevision }; receipt.current = null; save.mutate(); } }}>{t(save.isPending ? "chapterTitles.saving" : "chapterTitles.apply", { count: proposal?.changes.length ?? 0 })}</Button>
    {!observe.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("chapterTitles.modeBlocked")}</p>}
    {error !== null && <QueryErrorState error={error} code="AUDIOBOOK-CHAPTER-TITLES" {...(!busy ? { onRetry: () => { if (sourceReady()) void read(); else { receipt.current = null; setExpired(true); setError(null); void onRefresh(); } } } : {})} />}
    {write.uncertain && <p role="alert" className="mt-2 text-meta text-warning">{t("settingsPanels.uncertain")}</p>}
    {save.isSuccess && <p role="status" className="mt-2 text-meta">{t("chapterTitles.saved")}</p>}
  </details>;
}
