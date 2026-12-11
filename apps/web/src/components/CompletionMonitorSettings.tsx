import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { completionMonitorDraft, completionMonitorPayload, completionScheduleEligible, matchesCompletionMonitorReceipt, readCompletionMonitor, type CompletionMonitorDraft } from "../lib/completion-monitor.js";
import { jobTypeLabel } from "../lib/held-back.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, SelectInput, TextInput, Toggle } from "./ui/index.js";
import { useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";

export function CompletionMonitorSettings() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedCompletion key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedCompletion({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite("completion-monitor");
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<CompletionMonitorDraft | null>(null), [revision, setRevision] = useState(0), [conflict, setConflict] = useState(false);
  const pending = useRef<ReturnType<typeof completionMonitorPayload>>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["completion-monitor", ...scope, "admin"];
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = readCompletionMonitor(await api<unknown>("/system/completion-monitor", { signal })); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const view = query.isSuccess && !query.isFetching ? query.data : null, value = draft ?? (view ? completionMonitorDraft(view) : null);
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !view || !current() || !mode.mutationsAllowed) throw new Error();
    return write.request("/system/completion-monitor", { method: "PUT", body: JSON.stringify(payload) }, value => matchesCompletionMonitorReceipt(value, payload));
  }, onSuccess: () => { if (current()) { setDraft(null); setConflict(false); void query.refetch(); } }, onError: error => {
    if (current()) { if (error instanceof ApiRequestError && error.status === 409) setConflict(true); void query.refetch(); }
  } });
  const busy = save.isPending || write.pending || write.uncertain, blocked = !view || !mode.mutationsAllowed || busy || !write.readReady;
  useSettingsPanelState("completion-monitor", { dirty: draft !== null });
  const change = (next: CompletionMonitorDraft) => { setDraft(next); setRevision(value => value + 1); save.reset(); };
  const canAdd = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function";
  const payload = view && value ? completionMonitorPayload(value, view) : null;
  return <details id="completion-monitor" className="mt-8 scroll-mt-6 rounded-panel border border-rule p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer font-medium md:min-h-0">{t("completionMonitor.title")}</summary>
    <p className="mt-2 text-meta text-ink-3">{t("completionMonitor.intro")}</p>
    <p className="mt-2 text-meta text-warning">{t("completionMonitor.owner")}</p>
    <p className="mt-2 text-meta text-ink-3">{t("completionMonitor.semantics")}</p>
    {query.isFetching && <p role="status">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={null} code="COMPLETION-MONITOR" onRetry={() => void query.refetch()} />}
    {conflict && <p role="alert" className="mt-2 text-warning">{t("completionMonitor.conflict")}</p>}
    {view && value && <>
      <p className="mt-2 text-meta">{t(view.enabled ? "completionMonitor.savedEnabled" : "completionMonitor.savedDisabled")}</p>
      <fieldset disabled={blocked} className="mt-3 space-y-3"><legend className="sr-only">{t("completionMonitor.title")}</legend>
        <Toggle id={`${base}-enabled`} label={t("completionMonitor.enabled")} checked={value.enabled} onChange={enabled => change({ ...value, enabled })} />
        {value.targets.map((target, index) => {
          const known = view.schedules.some(schedule => schedule.name === target.scheduleName && completionScheduleEligible(schedule));
          const stored = view.targets.some(row => row.id === target.id && row.scheduleName === target.scheduleName);
          return <div key={target.id} className="grid gap-3 border-t border-rule pt-3 sm:grid-cols-2">
            <FormField htmlFor={`${base}-schedule-${target.id}`} label={t("completionMonitor.schedule")}><SelectInput id={`${base}-schedule-${target.id}`} value={target.scheduleName} onChange={event => change({ ...value, targets: value.targets.map(row => row.id === target.id ? { ...row, scheduleName: event.target.value } : row) })}><option value="">{t("completionMonitor.choose")}</option>{target.scheduleName && !known && <option value={target.scheduleName}>{t("completionMonitor.unavailableSchedule", { name: target.scheduleName })}</option>}{view.schedules.filter(completionScheduleEligible).map(schedule => <option key={schedule.name} value={schedule.name}>{jobTypeLabel(schedule.jobType)} · {schedule.name}{!schedule.enabled ? ` · ${t("completionMonitor.scheduleDisabled")}` : ""}</option>)}</SelectInput></FormField>
            <FormField htmlFor={`${base}-endpoint-${target.id}`} label={t("completionMonitor.endpoint")}><TextInput id={`${base}-endpoint-${target.id}`} type="password" autoComplete="new-password" spellCheck={false} maxLength={2048} value={target.endpoint} onChange={event => change({ ...value, targets: value.targets.map(row => row.id === target.id ? { ...row, endpoint: event.target.value } : row) })} /></FormField>
            <p className="text-meta text-ink-3">{t(stored ? "completionMonitor.retained" : "completionMonitor.required")}</p><Button variant="ghost" onClick={() => change({ ...value, targets: value.targets.filter((_, at) => at !== index) })}>{t("completionMonitor.remove")}</Button>
          </div>;
        })}
        <Button variant="secondary" disabled={!canAdd || value.targets.length >= 16} onClick={() => { if (canAdd) change({ ...value, targets: [...value.targets, { id: crypto.randomUUID(), scheduleName: "", endpoint: "" }] }); }}>{t("completionMonitor.add")}</Button>
      </fieldset>
      {view.schedulesIncomplete && <p className="mt-2 text-meta text-warning">{t("completionMonitor.partial")}</p>}
      {!view.schedules.some(completionScheduleEligible) && <p className="mt-2 text-meta text-ink-3">{t("completionMonitor.noSchedules")}</p>}
      {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("completionMonitor.modeBlocked")}</p>}
      {draft && !payload && <p className="mt-2 text-meta text-warning">{t("completionMonitor.invalid")}</p>}
      <DirtyFormActions dirty={draft !== null} revision={String(revision)} busy={busy} label={t("completionMonitor.title")} onCancel={() => { setDraft(null); setConflict(false); save.reset(); }} className="mt-3 flex flex-wrap gap-2"><Button disabled={blocked || !draft || !payload} onClick={() => { if (!blocked && payload) { pending.current = payload; save.mutate(); } }}>{t(save.isPending ? "completionMonitor.saving" : "common.save")}</Button><Button variant="ghost" disabled={save.isPending || write.pending || query.isFetching} onClick={() => void query.refetch()}>{t("completionMonitor.reload")}</Button></DirtyFormActions>
      {save.isError && !conflict && <p role="alert" className="mt-2 text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "completionMonitor.failed")}</p>}
      {save.isSuccess && !draft && <p role="status" className="mt-2">{t("completionMonitor.saved")}</p>}
    </>}
  </details>;
}
