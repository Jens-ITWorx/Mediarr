import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { movieSearchWindowPayload, readMovieSearchWindowPolicy } from "../lib/movie-search-window.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, TextInput } from "./ui/index.js";
import { isSettingsOk, useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
export function MovieSearchWindowSettings() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedMovieWindow key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedMovieWindow({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite("movie-search-window");
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<{ days: string; region: string } | null>(null), [conflict, setConflict] = useState(false);
  const pending = useRef<ReturnType<typeof movieSearchWindowPayload>>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["movie-search-window", ...scope, "admin"];
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const view = readMovieSearchWindowPolicy(await api<unknown>("/movie-search-window", { signal })); signal.throwIfAborted(); if (!current() || !view) throw new Error(); return view;
  } });
  const view = query.isSuccess && !query.isFetching ? query.data : null, value = draft ?? (view ? { days: String(view.daysBeforeDigitalRelease), region: view.region } : null);
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !view || !current() || !mode.mutationsAllowed) throw new Error();
    return write.request("/movie-search-window", { method: "PUT", body: JSON.stringify(payload) }, isSettingsOk);
  }, onSuccess: () => { if (current()) { setDraft(null); setConflict(false); void query.refetch(); for (const resource of ["movie", "movies", "wanted"]) void qc.invalidateQueries({ queryKey: [resource] }); } }, onError: error => {
    if (current()) { if (error instanceof ApiRequestError && error.status === 409) setConflict(true); void query.refetch(); }
  } });
  useSettingsPanelState("movie-search-window", { dirty: draft !== null });
  const busy = save.isPending || write.pending || write.uncertain, blocked = !view || !write.readReady || !mode.mutationsAllowed || busy;
  const payload = value && view ? movieSearchWindowPayload(value.days, value.region, view.revision) : null;
  const change = (patch: Partial<NonNullable<typeof value>>) => { if (value) { setDraft({ ...value, ...patch }); save.reset(); } };
  return <details id="movie-search-window" className="my-4 scroll-mt-6 rounded-panel border border-rule p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("movieWindow.title")}</summary>
    <p className="mt-2 text-meta text-ink-3">{t("movieWindow.scope")}</p><p className="mt-2 text-meta text-ink-3">{t("movieWindow.evidence")}</p>
    {query.isFetching && <p role="status">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={null} code="MOVIE-SEARCH-WINDOW" onRetry={() => void query.refetch()} />}
    {conflict && <p role="alert" className="mt-2 text-warning">{t("movieWindow.conflict")}</p>}
    {view && value && <>
      <p className="mt-2 text-meta text-ink-2">{view.daysBeforeDigitalRelease === 0 ? t("movieWindow.savedOff") : t("movieWindow.saved", { days: view.daysBeforeDigitalRelease, region: view.region })}</p>
      <fieldset disabled={blocked} className="mt-3 grid gap-3 sm:grid-cols-2"><legend className="sr-only">{t("movieWindow.title")}</legend>
        <FormField htmlFor={`${base}-days`} label={t("movieWindow.days")}><TextInput id={`${base}-days`} type="number" min="0" max="90" step="1" value={value.days} onChange={event => change({ days: event.target.value })} /></FormField>
        <FormField htmlFor={`${base}-region`} label={t("movieWindow.region")}><TextInput id={`${base}-region`} maxLength={2} autoComplete="off" value={value.region} onChange={event => change({ region: event.target.value.toUpperCase() })} /></FormField>
      </fieldset>
      {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("movieWindow.modeBlocked")}</p>}
      {draft && !payload && <p role="status" className="mt-2 text-meta text-warning">{t("movieWindow.invalid")}</p>}

      {save.isError && !conflict && <p role="alert" className="mt-2 text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "movieWindow.failed")}</p>}
      {save.isSuccess && !draft && <p role="status" className="mt-2">{t("movieWindow.savedNotice")}</p>}
    </>}
    {(view || draft) && <DirtyFormActions dirty={draft !== null} revision={JSON.stringify(draft)} busy={busy} label={t("movieWindow.title")} onCancel={() => { setDraft(null); setConflict(false); save.reset(); }} className="mt-3 flex flex-wrap gap-2"><Button disabled={blocked || !draft || !payload} onClick={() => { if (!blocked && payload) { pending.current = payload; save.mutate(); } }}>{t(save.isPending ? "movieWindow.saving" : "common.save")}</Button><Button variant="ghost" disabled={save.isPending || write.pending || query.isFetching} onClick={() => void query.refetch()}>{t("movieWindow.reload")}</Button></DirtyFormActions>}
  </details>;
}
