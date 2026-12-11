import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { readPosterPreference } from "../lib/poster-preference.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, Toggle } from "./ui/index.js";
import { isSettingsOk, useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
export function PosterPreferenceSettings() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedPosterPreference key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedPosterPreference({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite("poster-preference");
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<boolean | null>(null), [conflict, setConflict] = useState(false);
  const pending = useRef<{ preferDutch: boolean; expectedRevision: string } | null>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["poster-preference", ...scope, "admin"];
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = readPosterPreference(await api<unknown>("/poster-preference", { signal })); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const view = query.isSuccess && !query.isFetching ? query.data : null;
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !view || !current() || !mode.mutationsAllowed) throw new Error();
    return write.request("/poster-preference", { method: "PUT", body: JSON.stringify(payload) }, isSettingsOk);
  }, onSuccess: () => {
    if (!current()) return; setDraft(null); setConflict(false); void query.refetch();
    // Existing resolvers own versioned proxy URLs; refreshing reads never invents a provider URL.
    for (const resource of ["movie", "movies", "series", "home", "wanted", "calendar", "downloads", "collections", "resource-notices"]) void qc.invalidateQueries({ queryKey: [resource] });
  }, onError: error => { if (current()) { if (error instanceof ApiRequestError && error.status === 409) setConflict(true); void query.refetch(); } } });
  useSettingsPanelState("poster-preference", { dirty: draft !== null });
  const busy = save.isPending || write.pending || write.uncertain, blocked = !view || !write.readReady || !mode.mutationsAllowed || busy;
  return <details id="poster-preference" className="mb-4 rounded-control border border-rule p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("posterPreference.title")}</summary>
    <p className="mt-2 text-meta text-ink-3">{t("posterPreference.scope")}</p><p className="mt-2 text-meta text-ink-3">{t("posterPreference.fallback")}</p>
    {query.isFetching && <p role="status">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={null} code="POSTER-PREFERENCE" onRetry={() => void query.refetch()} />}
    {conflict && <p role="alert" className="mt-2 text-warning">{t("posterPreference.conflict")}</p>}
    {view && <><p className="mt-2 text-meta text-ink-2">{t(view.preferDutch ? "posterPreference.savedOn" : "posterPreference.savedOff")}</p>
      <fieldset disabled={blocked} className="mt-3"><legend className="sr-only">{t("posterPreference.title")}</legend><Toggle id={`${base}-prefer`} label={t("posterPreference.prefer")} checked={draft ?? view.preferDutch} onChange={value => { setDraft(value); save.reset(); }} /></fieldset>
      {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("posterPreference.modeBlocked")}</p>}
    </>}
    {(view || draft !== null) && <DirtyFormActions dirty={draft !== null} revision={String(draft)} busy={busy} label={t("posterPreference.title")} onCancel={() => { setDraft(null); setConflict(false); save.reset(); }} className="mt-3 flex flex-wrap gap-2"><Button disabled={blocked || draft === null} onClick={() => { if (!blocked && view && draft !== null) { pending.current = { preferDutch: draft, expectedRevision: view.revision }; save.mutate(); } }}>{t(save.isPending ? "posterPreference.saving" : "common.save")}</Button><Button variant="ghost" disabled={save.isPending || write.pending || query.isFetching} onClick={() => void query.refetch()}>{t("posterPreference.reload")}</Button></DirtyFormActions>}
    {save.isError && !conflict && <p role="alert" className="mt-2 text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "posterPreference.failed")}</p>}
    {save.isSuccess && draft === null && <p role="status" className="mt-2">{t("posterPreference.saved")}</p>}
  </details>;
}
