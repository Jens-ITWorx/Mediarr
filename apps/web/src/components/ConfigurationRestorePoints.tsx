import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { isConfigurationRestoreResult, readConfigurationRestoreList, readConfigurationRestorePreview, type ConfigurationRestorePreview, type ConfigurationReviewValue } from "../lib/configuration-restore-points.js";
import { confirmAction } from "./ConfirmHost.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { Button, QueryErrorState, SelectInput } from "./ui/index.js";

export function ConfigurationRestoreValue({ value }: { value: ConfigurationReviewValue }) {
  if (value.state === "missing") return <span className="text-ink-3">{t("configRestore.missing")}</span>;
  if (value.state === "redacted") return <span className="text-ink-3">{t(value.present ? "configRestore.secretPresent" : "configRestore.secretAbsent")}</span>;
  return <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{value.value === null ? t("configRestore.null") : value.value === "" ? t("configRestore.emptyValue") : String(value.value)}{value.truncated && <span className="ml-1 text-ink-3">{t("configRestore.valueTruncated")}</span>}</span>;
}
export function ConfigurationRestoreDiff({ view }: { view: ConfigurationRestorePreview }) {
  return <div className="mt-3 space-y-3">
    <p className="text-meta text-ink-2">{t("configRestore.coverage", { changes: view.review.shownChanges, totalChanges: view.review.totalChanges, fields: view.review.shownFields, totalFields: view.review.totalFields })}</p>
    {view.review.truncated && <p role="status" className="text-meta text-warning">{t("configRestore.truncated")}</p>}
    {view.includesConnections && <p className="text-meta text-ink-2">{t("configRestore.connections")}</p>}
    {view.changes.map((change, index) => <div key={`${change.table}:${index}`} className="rounded-control border border-rule p-3">
      <h4 className="text-ui font-medium [overflow-wrap:anywhere]">{t(`configRestore.table.${change.table}`)}{change.key !== null && <> · {change.key}</>}</h4>
      <p className="mt-1 text-meta text-ink-3">{t(`configRestore.action.${change.action}`)}</p>
      <div className="mt-2 overflow-x-auto"><table className="w-full text-left text-meta"><thead><tr className="border-b border-rule"><th scope="col" className="p-2">{t("configRestore.field")}</th><th scope="col" className="p-2">{t("configRestore.current")}</th><th scope="col" className="p-2">{t("configRestore.target")}</th></tr></thead><tbody>{change.values.map(value => <tr key={value.field} className="border-b border-rule last:border-b-0"><th scope="row" className="p-2 font-medium [overflow-wrap:anywhere]">{value.field}</th><td className="p-2 align-top"><ConfigurationRestoreValue value={value.current} /></td><td className="p-2 align-top"><ConfigurationRestoreValue value={value.target} /></td></tr>)}</tbody></table></div>
    </div>)}
    {view.reason && <p role="status" className="text-ui text-warning">{t(`configRestore.reason.${view.reason}`)}</p>}
  </div>;
}
export function ConfigurationRestorePoints() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedConfigurationRestorePoints key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedConfigurationRestorePoints({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), mode = useObserveMode(), write = useSettingsWrite("configuration-restore"), id = useId();
  const [open, setOpen] = useState(false), [selected, setSelected] = useState(""), [conflict, setConflict] = useState(false);
  const [success, setSuccess] = useState<{ undo: boolean } | null>(null), [confirming, setConfirming] = useState(false);
  const liveWriteAllowed = useRef(false); liveWriteAllowed.current = mode.mutationsAllowed && write.readReady;
  const lock = useRef(false), pending = useRef<{ id: string; revision: string } | null>(null);
  const current = () => qc.getQueryState(["session"])?.fetchStatus === "idle" && !qc.getQueryState(["session"])?.isInvalidated && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const listKey = ["configuration-restore-points", ...scope, "admin"];
  const list = useQuery({ queryKey: listKey, enabled: open, retry: false, gcTime: 0, queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = readConfigurationRestoreList(await api<unknown>("/configuration/restore-points", { signal })); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const points = current() && list.isSuccess && !list.isFetching ? list.data.points : null;
  const previewKey = ["configuration-restore-preview", ...scope, "admin", selected];
  const preview = useQuery({ queryKey: previewKey, enabled: !!points?.some(point => point.id === selected), retry: false, gcTime: 0, queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = readConfigurationRestorePreview(await api<unknown>(`/configuration/restore-points/${encodeURIComponent(selected)}`, { signal }), selected); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const view = points?.some(point => point.id === selected) && preview.isSuccess && !preview.isFetching ? preview.data : null;
  const fresh = (key: readonly unknown[]) => { const state = qc.getQueryState(key); return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated; };
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !current() || !liveWriteAllowed.current || !fresh(listKey) || !fresh(previewKey) || qc.getQueryData<ConfigurationRestorePreview>(previewKey)?.revision !== payload.revision) throw new Error();
    return write.request(`/configuration/restore-points/${encodeURIComponent(payload.id)}/restore`, { method: "POST", body: JSON.stringify({ expectedRevision: payload.revision }) }, isConfigurationRestoreResult);
  }, onSuccess: result => {
    const owned = current(); setSelected(""); setConflict(false); if (owned) setSuccess({ undo: result.undoPointId !== null });
    // A restored profile, connection or naming policy can affect every current configuration read.
    void qc.invalidateQueries();
  }, onError: error => { if (current()) { setConflict(error instanceof ApiRequestError && error.status === 409); void preview.refetch(); } }, onSettled: () => { lock.current = false; } });
  const busy = save.isPending || write.pending || write.uncertain || confirming;
  const allowed = !!view?.restorable && !!view.changes.length && current() && mode.mutationsAllowed && write.readReady && !busy && fresh(listKey) && fresh(previewKey);
  async function restore() {
    if (!allowed || !view || lock.current) return;
    let issued = false; const target = { id: view.id, revision: view.revision }; lock.current = true; setConfirming(true);
    try {
      if (!await confirmAction(t("configRestore.confirm"), { confirmLabel: t("configRestore.restore") })) return;
      if (!current() || !liveWriteAllowed.current || !fresh(listKey) || !fresh(previewKey) || qc.getQueryData<ConfigurationRestorePreview>(previewKey)?.revision !== target.revision) return;
      pending.current = target; setSuccess(null); issued = true; save.mutate();
    } finally { if (!issued) lock.current = false; setConfirming(false); }
  }
  return <details id="configuration-restore-points" className="mt-6 rounded-control border border-rule p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("configRestore.title")}</summary>
    <p className="mt-2 text-meta text-ink-2">{t("configRestore.scope")}</p>
    <p className="mt-2 text-meta text-ink-3">{t("configRestore.bound")}</p>
    {list.isFetching && <p role="status" className="mt-3">{t("common.loading")}</p>}
    {list.isError && <QueryErrorState error={null} code="CONFIG-RESTORE-LIST" onRetry={() => void list.refetch()} />}
    {points && <div className="mt-3 flex flex-wrap items-end gap-3"><label htmlFor={id} className="min-w-0 flex-1 text-meta">{t("configRestore.choose")}<SelectInput id={id} className="mt-1 w-full" value={selected} disabled={busy} onChange={event => { setSelected(event.target.value); setConflict(false); setSuccess(null); save.reset(); }}><option value="">{t("configRestore.choose")}</option>{points.map(point => <option key={point.id} value={point.id}>{formatDateTime(point.createdAt)} · {point.operation ?? t("configRestore.operationUnknown")} · {point.version}</option>)}</SelectInput></label><Button variant="ghost" disabled={busy || list.isFetching} onClick={() => void list.refetch()}>{t("configRestore.reload")}</Button></div>}
    {points?.length === 0 && <p className="mt-3 text-ui text-ink-3">{t("configRestore.empty")}</p>}
    {selected && preview.isFetching && <p role="status" className="mt-3">{t("common.loading")}</p>}
    {selected && preview.isError && points && <QueryErrorState error={null} code="CONFIG-RESTORE-PREVIEW" onRetry={() => void preview.refetch()} />}
    {view && <><p className="mt-3 text-meta text-ink-2">{view.operation}</p><ConfigurationRestoreDiff view={view} /><div className="mt-3 flex flex-wrap gap-3"><Button disabled={!allowed} onClick={() => void restore()}>{t(save.isPending ? "configRestore.restoring" : "configRestore.restore")}</Button><Button variant="ghost" disabled={busy} onClick={() => { save.reset(); setConflict(false); void preview.refetch(); }}>{t("configRestore.reviewAgain")}</Button></div></>}
    {!mode.mutationsAllowed && <p className="mt-3 text-meta text-warning">{t("configRestore.modeBlocked")}</p>}
    {conflict && <p role="alert" className="mt-3 text-warning">{t("configRestore.conflict")}</p>}
    {save.isError && !conflict && <p role="alert" className="mt-3 text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "configRestore.failed")}</p>}
    {success && <p role="status" className="mt-3 text-ui">{t(success.undo ? "configRestore.restoredUndo" : "configRestore.restored")}</p>}
  </details>;
}
