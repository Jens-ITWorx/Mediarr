import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { readSeriesEpisodeOrder, readSeriesEpisodeOrderOptions, readSeriesEpisodeOrderPreview, type SeriesOrderView } from "../lib/series-episode-order.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SelectInput } from "./ui/index.js";
import { SeriesOrderExamples } from "./SeriesOrderEvidence.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { PreviewRename } from "./PreviewRename.js";
import { SeriesTmdbAliasCorrection } from "./SeriesTmdbAliasCorrection.js";

type Props = { seriesId: string; title: string; detailReady: boolean };
type Choice = SeriesOrderView["selected"];
const choiceKey = (choice: Choice) => choice.kind === "aired" ? "aired" : `${choice.kind}:${choice.providerOrderId}`;
export function SeriesEpisodeOrder(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (!scope || !role) return null;
  return <ScopedOrder key={JSON.stringify([props.seriesId, ...scope, role])} {...props} scope={scope} role={role} />;
}
function ScopedOrder({ seriesId, title, detailReady, scope, role }: Props & { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient(), [open, setOpen] = useState(false);
  const key = ["series-episode-order", seriesId, ...scope, role];
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const view = readSeriesEpisodeOrder(await api<unknown>(`/series/${encodeURIComponent(seriesId)}/episode-order`, { signal })); signal.throwIfAborted(); if (!current() || !view) throw new Error(); return view;
  } });
  const view = open && query.isSuccess && !query.isFetching ? query.data : null;
  return <details className="mt-6 rounded-panel border border-rule p-3 text-ui" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer font-semibold md:min-h-8">{t("seriesOrder.title")}</summary>
    <p className="mt-2 max-w-prose text-meta text-ink-3">{t("seriesOrder.scope")}</p>
    {open && query.isFetching && <p role="status" className="mt-2 text-meta">{t("common.loading")}</p>}
    {open && query.isError && <QueryErrorState error={query.error} code="SERIES-ORDER" onRetry={() => void query.refetch()} />}
    {view && <div className="mt-2"><p className="font-medium">{t("seriesOrder.current", { kind: t(`seriesOrder.kind.${view.selected.kind}`) })}{view.status === "needs_review" ? ` · ${t("seriesOrder.needsReview")}` : ""}</p><SeriesOrderExamples view={view} /></div>}
    {role === "admin" && <OrderControls open={open} seriesId={seriesId} title={title} detailReady={detailReady} view={view} scope={scope} queryKey={key} reload={() => query.refetch()} />}
    {role === "admin" && open && <SeriesTmdbAliasCorrection seriesId={seriesId} scope={scope} />}
  </details>;
}
function OrderControls({ open, seriesId, title, detailReady, view, scope, queryKey, reload }: Props & {
  open: boolean;
  view: SeriesOrderView | null; scope: readonly [string, boolean]; queryKey: readonly unknown[]; reload: () => Promise<unknown>;
}) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite(`series-episode-order:${seriesId}`);
  const [options, setOptions] = useState<NonNullable<ReturnType<typeof readSeriesEpisodeOrderOptions>> | null>(null);
  const [draft, setDraft] = useState<Choice | null>(null), [reading, setReading] = useState<"options" | "preview" | null>(null);
  const [preview, setPreview] = useState<Omit<NonNullable<ReturnType<typeof readSeriesEpisodeOrderPreview>>, "previewToken"> | null>(null);
  const [error, setError] = useState<unknown>(null), [conflict, setConflict] = useState(false), [expired, setExpired] = useState(false);
  const controller = useRef<AbortController | null>(null), alive = useRef(true), generation = useRef(0);
  const receipt = useRef<{ token: string; choice: string; revision: string } | null>(null);
  const lastRead = useRef<"options" | "preview" | null>(null);
  const pending = useRef<{ expectedRevision: string; previewToken: string; selected: Choice } | null>(null);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const currentView = () => {
    const state = qc.getQueryState(queryKey), latest = readSeriesEpisodeOrder(qc.getQueryData(queryKey));
    return current() && detailReady && state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && view && latest?.revision === view.revision ? latest : null;
  };
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current += 1; controller.current?.abort(); receipt.current = null; }; }, []);
  useEffect(() => { if (!open) { controller.current?.abort(); generation.current += 1; receipt.current = null; setReading(null); setPreview(null); setExpired(false); } }, [open]);
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => { receipt.current = null; setExpired(true); }, Math.max(0, Date.parse(preview.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [preview?.expiresAt]);
  const clearPreview = () => { receipt.current = null; setPreview(null); setExpired(false); setConflict(false); };
  const choice: Choice = draft ?? view?.selected ?? { kind: "aired", providerOrderId: null };
  const providerChoiceKnown = choice.kind === "aired" || options?.options.some(option => option.kind === choice.kind && option.providerOrderId === choice.providerOrderId) === true;
  const load = async (kind: "options" | "preview") => {
    if (!currentView() || reading || write.pending || write.uncertain) return;
    controller.current?.abort(); const request = new AbortController(), epoch = ++generation.current; controller.current = request;
    lastRead.current = kind;
    setReading(kind); setError(null); clearPreview();
    try {
      const raw = await api<unknown>(`/series/${encodeURIComponent(seriesId)}/episode-order/${kind}`, { method: "POST", body: JSON.stringify(kind === "options" ? {} : { kind: choice.kind, ...(choice.providerOrderId ? { providerOrderId: choice.providerOrderId } : {}) }), signal: request.signal });
      request.signal.throwIfAborted(); if (epoch !== generation.current || !current()) return;
      if (!currentView()) { setConflict(true); void reload(); return; }
      if (kind === "options") { const result = readSeriesEpisodeOrderOptions(raw); if (!result) throw new Error(); setOptions(result); }
      else { const result = readSeriesEpisodeOrderPreview(raw, choice); if (!result || result.expectedRevision !== view?.revision) throw new Error(); const { previewToken, ...display } = result; receipt.current = { token: previewToken, choice: choiceKey(choice), revision: result.expectedRevision }; setPreview(display); }
    } catch (failure) { if (!request.signal.aborted && current() && epoch === generation.current) { setError(failure); if (failure instanceof ApiRequestError && failure.status === 409) { setConflict(true); void reload(); } } }
    finally { if (alive.current && epoch === generation.current) setReading(null); }
  };
  const apply = useMutation({ mutationFn: async () => {
    lastRead.current = null;
    const payload = pending.current; pending.current = null;
    if (!payload || !currentView() || !mode.mutationsAllowed || !preview || !preview.canApply || preview.expectedRevision !== view?.revision || expired || Date.parse(preview.expiresAt) <= Date.now()) throw new Error();
    return write.request(`/series/${encodeURIComponent(seriesId)}/episode-order`, { method: "PUT", body: JSON.stringify({ expectedRevision: payload.expectedRevision, previewToken: payload.previewToken }) }, (value): value is SeriesOrderView => {
      const parsed = readSeriesEpisodeOrder(value); return parsed !== null && choiceKey(parsed.selected) === choiceKey(payload.selected);
    });
  }, onSuccess: () => { if (current()) { setDraft(null); clearPreview(); void reload(); void qc.invalidateQueries({ queryKey: ["series", seriesId] }); void qc.invalidateQueries({ queryKey: ["rename-preview", `series:${seriesId}`] }); void qc.invalidateQueries({ queryKey: ["wanted"] }); } }, onError: failure => { if (current()) { setError(failure); receipt.current = null; if (failure instanceof ApiRequestError && failure.status === 409) setConflict(true); void reload(); } } });
  const busy = reading !== null || apply.isPending || write.pending || write.uncertain;
  const previewCurrent = !!view && !!preview && !!receipt.current && !expired && preview.expectedRevision === view.revision && receipt.current.revision === view.revision && receipt.current.choice === choiceKey(choice) && Date.parse(preview.expiresAt) > Date.now();
  const blocked = !view || !detailReady || busy;
  return <div className="mt-3 space-y-2 border-t border-rule pt-3">
    <p className="max-w-prose text-meta text-ink-3">{t("seriesOrder.providerRead")}</p>
    <Button variant="secondary" disabled={blocked} onClick={() => void load("options")}>{t(reading === "options" ? "seriesOrder.loadingOptions" : "seriesOrder.loadOptions")}</Button>
    {view && options?.options.length === 0 && <p role="status" className="text-meta text-ink-3">{t("seriesOrder.noOptions")}</p>}
    {view && <label className="grid gap-1 text-meta" htmlFor={`${base}-choice`}>{t("seriesOrder.choose")}<SelectInput id={`${base}-choice`} value={choiceKey(choice)} disabled={blocked} onChange={event => {
      const option = options?.options.find(candidate => choiceKey(candidate) === event.target.value);
      if (event.target.value !== "aired" && !option) return;
      clearPreview(); setError(null); apply.reset();
      const selected: Choice = option ? { kind: option.kind, providerOrderId: option.providerOrderId } : { kind: "aired", providerOrderId: null };
      setDraft(choiceKey(selected) === choiceKey(view.selected) ? null : selected);
    }}><option value="aired">{t("seriesOrder.kind.aired")}</option>{choice.kind !== "aired" && !providerChoiceKnown && <option value={choiceKey(choice)} disabled>{t("seriesOrder.currentUnavailable", { kind: t(`seriesOrder.kind.${choice.kind}`) })}</option>}{options?.options.map(option => <option key={option.providerOrderId} value={choiceKey(option)}>{t(`seriesOrder.kind.${option.kind}`)} · {option.name} · {t("seriesOrder.optionCount", { episodes: formatNumber(option.episodeCount), groups: formatNumber(option.groupCount) })}</option>)}</SelectInput></label>}
    <Button variant="secondary" disabled={blocked || !providerChoiceKnown} onClick={() => void load("preview")}>{t(reading === "preview" ? "seriesOrder.previewing" : "seriesOrder.preview")}</Button>
    {view && preview && <div className="border-l-2 border-info pl-3"><h4 className="font-medium">{t("seriesOrder.previewTitle", { kind: t(`seriesOrder.kind.${preview.selected.kind}`) })}</h4><SeriesOrderExamples view={preview} /><p className="mt-2 text-meta text-ink-3">{t("seriesOrder.expires", { date: formatDateTime(preview.expiresAt) })}</p>{(!previewCurrent || expired) && !apply.isPending && !write.pending && <p role="status" className="text-meta text-warning">{t("seriesOrder.stalePreview")}</p>}</div>}
    {conflict && <p role="alert" className="text-meta text-warning">{t("seriesOrder.conflict")}</p>}
    {error !== null && !conflict && <QueryErrorState error={error} code="SERIES-ORDER-REVIEW" onRetry={() => { if (lastRead.current && currentView() && !busy) void load(lastRead.current); else { setError(null); void reload(); } }} />}
    {write.uncertain && <p role="alert" className="text-meta text-warning">{t("settingsPanels.uncertain")}</p>}
    {!mode.mutationsAllowed && <p className="text-meta text-warning">{t("seriesOrder.modeBlocked")}</p>}
    <DirtyFormActions dirty={draft !== null} revision={choiceKey(choice)} busy={busy} label={t("seriesOrder.title")} onCancel={() => { controller.current?.abort(); generation.current += 1; setReading(null); setDraft(null); clearPreview(); setError(null); }} className="flex flex-wrap gap-2">
      <Button disabled={blocked || !write.readReady || !mode.mutationsAllowed || !previewCurrent || !preview?.canApply} onClick={() => { const proof = receipt.current; if (!blocked && proof && previewCurrent && preview?.canApply) { pending.current = { expectedRevision: proof.revision, previewToken: proof.token, selected: choice }; receipt.current = null; apply.mutate(); } }}>{t(apply.isPending ? "seriesOrder.saving" : "seriesOrder.save")}</Button>
      <Button variant="ghost" disabled={busy} onClick={() => void reload()}>{t("seriesOrder.reload")}</Button>
    </DirtyFormActions>
    {apply.isSuccess && <p role="status" className="text-meta">{t("seriesOrder.saved")}</p>}
    {view && <div><p className="mb-2 text-meta text-ink-3">{t("seriesOrder.renameSeparate")}</p><PreviewRename resourceRef={`series:${seriesId}`} title={title} detailReady={() => currentView() !== null} /></div>}
  </div>;
}
