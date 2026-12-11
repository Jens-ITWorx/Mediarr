import { useEffect, useId, useReducer, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { readReportedClientStorage, storageWarningBytes, STORAGE_GIB } from "../lib/client-reported-storage.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, StateChip, TextInput } from "./ui/index.js";
import { isSettingsOk, useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";

export function ClientReportedStorage({ clientId, reportedStorage }: { clientId: string; reportedStorage: unknown }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedClientStorage key={JSON.stringify([clientId, ...scope])} clientId={clientId} reportedStorage={reportedStorage} scope={scope} />;
}
function ScopedClientStorage({ clientId, reportedStorage, scope }: { clientId: string; reportedStorage: unknown; scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite(`client:${clientId}`);
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<string | null>(null), [conflict, setConflict] = useState(false), [, refreshClock] = useReducer(value => value + 1, 0);
  const pending = useRef<{ minFreeBytes: number; expectedRevision: string } | null>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["client-reported-storage", ...scope, "admin", clientId];
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = await api<{ clients?: unknown }>("/download-clients", { signal }); signal.throwIfAborted();
    const found = Array.isArray(result.clients) ? result.clients.find((row: unknown) => !!row && typeof row === "object" && "id" in row && row.id === clientId) : null;
    const view = readReportedClientStorage(found && typeof found === "object" && "reportedStorage" in found ? found.reportedStorage : null);
    if (!current() || !view) throw new Error(); return view;
  } });
  const view = query.isSuccess && !query.isFetching ? readReportedClientStorage(query.data) : null;
  const displayed = write.readReady && !query.isError && !query.isFetching ? open ? view : readReportedClientStorage(reportedStorage) : null;
  const observedAt = displayed?.observedAt ?? null;
  useEffect(() => {
    if (!observedAt) return; const observed = Date.parse(observedAt), now = Date.now(), remaining = observed + 600_000 - now;
    if (!Number.isFinite(observed) || observed > now || remaining <= 0) return;
    const timer = window.setTimeout(refreshClock, remaining + 1); return () => window.clearTimeout(timer);
  }, [observedAt]);
  const reload = () => Promise.allSettled([qc.invalidateQueries({ queryKey: ["download-clients"] }), query.refetch()]);
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !view || !current() || !mode.mutationsAllowed) throw new Error();
    return write.request(`/download-clients/${encodeURIComponent(clientId)}/storage-warning`, { method: "PUT", body: JSON.stringify(payload) }, isSettingsOk);
  }, onSuccess: () => { if (current()) { setDraft(null); setConflict(false); void reload(); } }, onError: error => {
    if (current()) { if (error instanceof ApiRequestError && error.status === 409) setConflict(true); void reload(); }
  } });
  useSettingsPanelState(`client:${clientId}`, { dirty: draft !== null });
  const busy = save.isPending || write.pending || write.uncertain, blocked = !view || !write.readReady || !mode.mutationsAllowed || busy;
  const value = draft ?? (view ? String(view.warning.minFreeBytes / STORAGE_GIB) : ""), bytes = storageWarningBytes(value);
  return <div className="mt-3 space-y-1 text-meta">
    <p className="font-medium text-ink-2">{t("clientStorage.title")}</p>
    <p className="text-ink-3">{t("clientStorage.scope")}</p>
    {!displayed || displayed.state === "unknown" ? <p role="status" className="text-ink-3">{t("clientStorage.unknown")}{displayed?.reason ? ` · ${t(`clientStorage.reason.${displayed.reason}`)}` : ""}</p> : <>
      {displayed.folders.map(folder => <div key={folder.role} className="flex flex-wrap items-center gap-2"><span className="text-ink-2">{t(`clientStorage.role.${folder.role}`)}</span><span className={folder.state === "low" ? "text-warning" : "text-ink-3"}>{folder.freeBytes === null ? t("clientStorage.freeUnknown") : t("clientStorage.free", { value: formatBytes(folder.freeBytes) })}{folder.totalBytes === null || folder.totalBytes <= 0 ? ` · ${t("clientStorage.totalUnknown")}` : ` · ${t("clientStorage.total", { value: formatBytes(folder.totalBytes) })}`}{folder.approximate ? ` · ${t("clientStorage.approximate")}` : ""}</span><StateChip tone={folder.state === "low" ? "warning" : "neutral"}>{t(`clientStorage.state.${folder.state}`)}</StateChip></div>)}
      <p className="text-ink-3">{t("clientStorage.observed", { time: formatDateTime(displayed.observedAt!) })}</p>
    </>}
    <details className="mt-2" onToggle={event => setOpen(event.currentTarget.open)}><summary className="min-h-11 cursor-pointer font-medium md:min-h-0">{t("clientStorage.warningTitle")}</summary>
      {query.isFetching && <p role="status">{t("common.loading")}</p>}
      {query.isError && <QueryErrorState error={null} code="CLIENT-STORAGE" onRetry={() => void reload()} />}
      {conflict && <p role="alert" className="mt-2 text-warning">{t("clientStorage.conflict")}</p>}
      {view && <>
        <p className="mt-2 text-ink-3">{view.warning.enabled ? t("clientStorage.savedThreshold", { value: formatBytes(view.warning.minFreeBytes) }) : t("clientStorage.warningDisabled")}</p>
        <fieldset disabled={blocked} className="mt-2"><legend className="sr-only">{t("clientStorage.warningTitle")}</legend><FormField htmlFor={`${base}-threshold`} label={t("clientStorage.threshold")}><TextInput id={`${base}-threshold`} type="number" min="0" step="any" value={value} onChange={event => { setDraft(event.target.value); save.reset(); }} /></FormField></fieldset>
        <p className="mt-2 text-ink-3">{t("clientStorage.thresholdHint")}</p>
        {!mode.mutationsAllowed && <p className="mt-2 text-warning">{t("clientStorage.modeBlocked")}</p>}
        {draft !== null && bytes === null && <p role="status" className="mt-2 text-warning">{t("clientStorage.invalid")}</p>}
        <DirtyFormActions dirty={draft !== null} revision={value} busy={busy} label={t("clientStorage.warningTitle")} onCancel={() => { setDraft(null); setConflict(false); save.reset(); }} className="mt-2 flex flex-wrap gap-2"><Button disabled={blocked || draft === null || bytes === null} onClick={() => { if (!blocked && view && bytes !== null) { pending.current = { minFreeBytes: bytes, expectedRevision: view.warning.revision }; save.mutate(); } }}>{t(save.isPending ? "clientStorage.saving" : "common.save")}</Button><Button variant="ghost" disabled={save.isPending || write.pending || query.isFetching} onClick={() => void reload()}>{t("clientStorage.reload")}</Button></DirtyFormActions>
        {save.isError && !conflict && <p role="alert" className="mt-2 text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "clientStorage.failed")}</p>}
        {save.isSuccess && draft === null && <p role="status" className="mt-2">{t("clientStorage.saved")}</p>}
      </>}
    </details>
  </div>;
}
