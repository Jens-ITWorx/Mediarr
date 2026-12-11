import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDate, formatDateTime, formatNumber } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { isLetterboxdApplied, letterboxdCsv, letterboxdDiarySchema, letterboxdSelection, readLetterboxdPreview, validLetterboxdFile, type LetterboxdKind, type LetterboxdReview } from "../lib/letterboxd-import.js";
import { confirmAction } from "./ConfirmHost.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { ChoiceInput, FileInput, Button, ExactTime, FormField, SectionLabel, SelectInput } from "./ui/index.js";
const watchedDate = (day: string | null) => day === null ? t("letterboxd.dateUnknown") : formatDate(day);
const stars = (halfStars: number | null) => halfStars === null ? t("letterboxd.ratingUnknown") : t("letterboxd.rating", { rating: formatNumber(halfStars / 2) });

export function LetterboxdReviewRows({ review, selected, onSelected, disabled, page, onPage }: { review: LetterboxdReview; selected: ReadonlySet<string>; onSelected: (selected: Set<string>) => void; disabled: boolean; page: number; onPage: (page: number) => void }) {
  const [unresolvedPage, setUnresolvedPage] = useState(0);
  return <div className="mt-4 space-y-3">
    <p className="text-ui">{t("letterboxd.summary", { rows: formatNumber(review.totalRows), matches: formatNumber(review.matches.length), unresolved: formatNumber(review.unresolved.length) })}</p>
    <p className="text-meta text-ink-3">{t("letterboxd.expires", { at: formatDateTime(review.expiresAt) })}</p>
    {review.matches.length > 0 && <>
      <div className="flex flex-wrap gap-3"><Button variant="ghost" disabled={disabled} onClick={() => onSelected(new Set(review.matches.map(match => match.movieId)))}>{t("letterboxd.selectAll", { count: formatNumber(review.matches.length) })}</Button><Button variant="ghost" disabled={disabled || selected.size === 0} onClick={() => onSelected(new Set())}>{t("letterboxd.clearSelection")}</Button></div>
      <ul className="divide-y divide-rule rounded-control border border-rule px-3">{review.matches.slice(page * 50, (page + 1) * 50).map(match => <li key={match.movieId} className="py-3">
        <label className="flex min-h-11 items-start gap-3 text-ui"><ChoiceInput type="checkbox" className="mt-1 size-5 shrink-0 accent-accent" checked={selected.has(match.movieId)} disabled={disabled} onChange={event => { const next = new Set(selected); if (event.target.checked) next.add(match.movieId); else next.delete(match.movieId); onSelected(next); }} /><span className="min-w-0 [overflow-wrap:anywhere]">{match.title} ({match.year})<span className="mt-1 block text-meta text-ink-3">{t("letterboxd.csvRows", { rows: match.rows.map(formatNumber).join(", ") })}</span></span></label>
        <dl className="ml-8 grid gap-2 text-meta sm:grid-cols-2"><div><dt className="text-ink-3">{t("letterboxd.previous")}</dt><dd>{stars(match.previousRating)} · {watchedDate(match.previousWatchedDate)}</dd></div><div><dt className="text-ink-3">{t("letterboxd.after")}</dt><dd>{stars(match.ratingHalfStars)} · {watchedDate(match.watchedDate)}</dd></div></dl>
      </li>)}</ul>
      <div className="flex flex-wrap items-center gap-3 text-meta"><span>{t("letterboxd.page", { page: page + 1, pages: Math.ceil(review.matches.length / 50) })}</span><Button variant="ghost" disabled={disabled || page === 0} onClick={() => onPage(page - 1)}>{t("common.previous")}</Button><Button variant="ghost" disabled={disabled || (page + 1) * 50 >= review.matches.length} onClick={() => onPage(page + 1)}>{t("common.next")}</Button></div>
    </>}
    {review.unresolved.length > 0 && <details className="rounded-control border border-rule p-3"><summary className="min-h-11 cursor-pointer text-ui md:min-h-0">{t("letterboxd.unresolved", { count: formatNumber(review.unresolved.length) })}</summary><ul className="divide-y divide-rule text-meta">{review.unresolved.slice(unresolvedPage * 50, (unresolvedPage + 1) * 50).map(row => <li key={row.row} className="py-2 [overflow-wrap:anywhere]">{t("letterboxd.row", { row: row.row })} · {row.title} ({row.year}) · {t(`letterboxd.reason.${row.reason}`)}</li>)}</ul><div className="mt-2 flex flex-wrap items-center gap-3 text-meta"><span>{t("letterboxd.page", { page: unresolvedPage + 1, pages: Math.ceil(review.unresolved.length / 50) })}</span><Button variant="ghost" disabled={disabled || unresolvedPage === 0} onClick={() => setUnresolvedPage(unresolvedPage - 1)}>{t("common.previous")}</Button><Button variant="ghost" disabled={disabled || (unresolvedPage + 1) * 50 >= review.unresolved.length} onClick={() => setUnresolvedPage(unresolvedPage + 1)}>{t("common.next")}</Button></div></details>}
  </div>;
}
export function LetterboxdImport() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedLetterboxdImport key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedLetterboxdImport({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite("letterboxd-import");
  const [kind, setKind] = useState<LetterboxdKind | "">(""), [file, setFile] = useState<File | null>(null), [view, setView] = useState<LetterboxdReview | null>(null), [selected, setSelected] = useState<Set<string>>(() => new Set()), [page, setPage] = useState(0), [expired, setExpired] = useState(false), [confirming, setConfirming] = useState(false);
  const input = useRef<HTMLInputElement>(null), pendingFile = useRef<{ file: File; kind: LetterboxdKind } | null>(null), token = useRef<string | null>(null), pendingApply = useRef<{ token: string; ids: string[] } | null>(null), lock = useRef(false), live = useRef(false);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" && qc.getQueryState(["session"])?.fetchStatus === "idle" && !qc.getQueryState(["session"])?.isInvalidated;
  live.current = mode.mutationsAllowed && write.readReady;
  useEffect(() => () => { token.current = null; pendingFile.current = null; pendingApply.current = null; }, []);
  useEffect(() => { if (!view) return; const timer = setTimeout(() => { token.current = null; setExpired(true); }, Math.max(0, Date.parse(view.expiresAt) - Date.now())); return () => clearTimeout(timer); }, [view]);
  const preview = useMutation({ mutationFn: async () => {
    const request = pendingFile.current; pendingFile.current = null;
    if (!request || !current()) throw new Error(); const csv = await letterboxdCsv(request.file);
    if (!current()) throw new Error(); const result = readLetterboxdPreview(await api<unknown>("/migration/letterboxd/preview", { method: "POST", body: JSON.stringify({ csv, kind: request.kind }) }));
    if (!current() || !result) throw new Error(); const { previewToken, ...review } = result; token.current = previewToken; return review;
  }, onSuccess: review => { if (current()) { setView(review); setSelected(new Set()); setPage(0); setExpired(false); } }, onSettled: () => { lock.current = false; } });
  const apply = useMutation({ mutationFn: async () => {
    const request = pendingApply.current; pendingApply.current = null;
    if (!request || !current() || !live.current || !view || Date.parse(view.expiresAt) <= Date.now()) throw new Error();
    return write.request("/migration/letterboxd/apply", { method: "POST", body: JSON.stringify({ previewToken: request.token, movieIds: request.ids }) }, (value): value is { imported: number; scope: "household-presentation" } => isLetterboxdApplied(value, request.ids.length));
  }, onSuccess: () => { setView(null); setSelected(new Set()); void qc.invalidateQueries({ predicate: query => ["movie", "movies", "home", "insights-storage", "watch-state"].includes(String(query.queryKey[0])) }); }, onSettled: () => { lock.current = false; } });
  const busy = preview.isPending || apply.isPending || write.pending || write.uncertain || confirming;
  function clear() { if (busy || lock.current) return; token.current = null; setView(null); setSelected(new Set()); setPage(0); setExpired(false); preview.reset(); apply.reset(); }
  function requestPreview() {
    if (!kind || !validLetterboxdFile(file) || !file || busy || lock.current || !current()) return;
    clear(); pendingFile.current = { file, kind }; setFile(null); if (input.current) input.current.value = ""; lock.current = true; preview.mutate();
  }
  const chosen = view ? letterboxdSelection(view, selected) : null;
  async function requestApply() {
    if (!view || !chosen || !token.current || expired || Date.parse(view.expiresAt) <= Date.now() || busy || lock.current || !current() || !live.current) return;
    lock.current = true; setConfirming(true); let issued = false;
    try {
      if (!await confirmAction(t("letterboxd.confirm", { count: formatNumber(chosen.length) }), { confirmLabel: t("letterboxd.apply", { count: formatNumber(chosen.length) }) })) return;
      if (!current() || !live.current || !token.current || Date.parse(view.expiresAt) <= Date.now()) return;
      pendingApply.current = { token: token.current, ids: chosen }; token.current = null; setExpired(true); issued = true; apply.mutate();
    } finally { if (!issued) lock.current = false; setConfirming(false); }
  }
  return <section id="letterboxd-import" className="mt-8 scroll-mt-6">
    <SectionLabel>{t("letterboxd.title")}</SectionLabel><p className="mt-2 text-ui text-ink-2">{t("letterboxd.scope")}</p><p className="mt-2 text-meta text-ink-3">{t("letterboxd.files")}</p><p className="mt-2 text-meta text-warning">{t("letterboxd.watchedWarning")}</p>
    <fieldset disabled={busy || !current()} className="mt-3 grid gap-3 sm:grid-cols-2"><legend className="sr-only">{t("letterboxd.source")}</legend><FormField htmlFor={`${base}-kind`} label={t("letterboxd.kind")}><SelectInput id={`${base}-kind`} value={kind} onChange={event => { clear(); const next = event.target.value; setKind(next === "diary" || next === "watched" || next === "ratings" ? next : ""); }}><option value="">{t("letterboxd.chooseKind")}</option><option value="diary">diary.csv</option><option value="watched">watched.csv</option><option value="ratings">ratings.csv</option></SelectInput></FormField><FormField htmlFor={`${base}-file`} label={t("letterboxd.file")}><FileInput ref={input} id={`${base}-file`}  accept=".csv,text/csv" className="min-h-11 w-full min-w-0 text-ui" onChange={event => { clear(); setFile(event.target.files?.[0] ?? null); }} /></FormField></fieldset>
    {file && !validLetterboxdFile(file) && <p role="alert" className="mt-2 text-danger">{t("letterboxd.invalidFile")}</p>}
    <DirtyFormActions dirty={file !== null || view !== null} busy={busy} revision={`${kind}:${file?.name ?? ""}:${view?.expiresAt ?? ""}:${selected.size}`} label={t("letterboxd.title")} onCancel={() => { clear(); setFile(null); if (input.current) input.current.value = ""; }} className="mt-3 flex flex-wrap gap-3"><Button variant="secondary" disabled={busy || !kind || !validLetterboxdFile(file) || !current()} onClick={requestPreview}>{t(preview.isPending ? "letterboxd.previewing" : "letterboxd.preview")}</Button>{view && <Button disabled={busy || !chosen || expired || !token.current || !current() || !live.current} onClick={() => void requestApply()}>{t(apply.isPending ? "letterboxd.applying" : "letterboxd.apply", { count: formatNumber(selected.size) })}</Button>}</DirtyFormActions>
    {preview.isError && <p role="alert" className="mt-3 text-danger">{t("letterboxd.previewFailed")}</p>}
    {view && current() && <LetterboxdReviewRows key={view.expiresAt} review={view} selected={selected} onSelected={setSelected} disabled={busy || expired} page={page} onPage={setPage} />}
    {view && expired && !apply.isPending && !apply.isSuccess && <p role="status" className="mt-3 text-warning">{t("letterboxd.expired")}</p>}
    {!mode.mutationsAllowed && <p className="mt-3 text-meta text-warning">{t("letterboxd.modeBlocked")}</p>}
    {apply.isError && <p role="alert" className="mt-3 text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : apply.error instanceof ApiRequestError && apply.error.status === 409 ? "letterboxd.conflict" : "letterboxd.applyFailed")}</p>}
    {apply.isSuccess && current() && <p role="status" className="mt-3 text-ui">{t("letterboxd.applied", { count: formatNumber(apply.data.imported) })}</p>}
  </section>;
}
export function LetterboxdDiaryFacts({ value }: { value: unknown }) {
  const parsed = letterboxdDiarySchema.safeParse(value); if (!parsed.success) return null; const diary = parsed.data;
  return <div className="mt-3 text-meta text-ink-2"><p>{t("letterboxd.diaryFacts", { rating: diary.rating === null ? t("letterboxd.ratingUnknown") : t("letterboxd.rating", { rating: formatNumber(diary.rating) }), date: watchedDate(diary.watchedDate) })}</p><p className="text-ink-3">{t("letterboxd.importedAt")} <ExactTime at={diary.importedAt}>{formatDateTime(diary.importedAt)}</ExactTime> · {t("letterboxd.presentationOnly")}</p></div>;
}
