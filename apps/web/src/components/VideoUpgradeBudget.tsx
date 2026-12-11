import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { STORAGE_GIB } from "../lib/client-reported-storage.js";
import { readVideoUpgradeBudget, videoUpgradeBudgetPayload } from "../lib/video-upgrade-budget.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, TextInput, Toggle } from "./ui/index.js";
import { isSettingsOk, useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";

/** Household readers never request the global account's traffic counters. */
export function VideoUpgradeBudget() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedBudget key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedBudget({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite("video-upgrade-budget");
  const [draft, setDraft] = useState<{ enabled: boolean; gib: string } | null>(null), [conflict, setConflict] = useState(false), [, tick] = useState(0);
  const pending = useRef<ReturnType<typeof videoUpgradeBudgetPayload>>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["video-upgrade-budget", ...scope, "admin"];
  const query = useQuery({ queryKey: key, retry: false, gcTime: 0, refetchOnWindowFocus: "always", refetchInterval: 60_000, queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const parsed = readVideoUpgradeBudget(await api<unknown>("/video-upgrade-budget", { signal })); signal.throwIfAborted(); if (!current() || !parsed) throw new Error(); return parsed;
  } });
  const view = query.isSuccess && !query.isFetching ? readVideoUpgradeBudget(query.data) : null;
  useEffect(() => {
    if (!query.data) return;
    const delay = Date.parse(query.data.resetsAt) - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(() => { tick(value => value + 1); void query.refetch(); }, delay + 1);
    return () => clearTimeout(timer);
  }, [query.data?.resetsAt]);
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !view || !current() || !mode.mutationsAllowed) throw new Error();
    return write.request("/video-upgrade-budget", { method: "PUT", body: JSON.stringify(payload) }, isSettingsOk);
  }, onSuccess: () => { if (current()) { setDraft(null); setConflict(false); void query.refetch(); void qc.invalidateQueries({ queryKey: ["wanted"] }); } }, onError: error => { if (current()) { if (error instanceof ApiRequestError && error.status === 409) setConflict(true); void query.refetch(); } } });
  useSettingsPanelState("video-upgrade-budget", { dirty: draft !== null });
  const busy = save.isPending || write.pending || write.uncertain, blocked = !view || !write.readReady || !mode.mutationsAllowed || busy;
  const value = draft ?? { enabled: view?.enabled ?? false, gib: view?.weeklyLimitBytes ? String(view.weeklyLimitBytes / STORAGE_GIB) : "" };
  const payload = view ? videoUpgradeBudgetPayload(value.enabled, value.gib, view.revision) : null;
  return <section className="mb-3 rounded-control border border-rule p-3" aria-label={t("upgradeBudget.title")}>
    <h3 className="text-ui font-medium">{t("upgradeBudget.title")}</h3>
    <p className="mt-1 max-w-prose text-meta text-ink-3">{t("upgradeBudget.scope")}</p>
    {query.isFetching && <p role="status" className="mt-2 text-meta">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={null} code="UPGRADE-BUDGET" onRetry={() => void query.refetch()} />}
    {view && <div className="mt-2 space-y-1 text-meta">
      <p>{t(view.enabled ? "upgradeBudget.enabled" : "upgradeBudget.disabled")}</p>
      {view.enabled && view.valid && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt>{t("upgradeBudget.limit")}</dt><dd>{formatBytes(view.weeklyLimitBytes!)}</dd>
        <dt>{t("upgradeBudget.charged")}</dt><dd>{formatBytes(view.chargedBytes!)}</dd>
        <dt>{t("upgradeBudget.reserved")}</dt><dd>{formatBytes(view.reservedBytes!)}</dd>
        <dt>{t("upgradeBudget.recorded")}</dt><dd>{formatBytes(view.recordedDownloadedBytes!)}</dd>
        <dt>{t("upgradeBudget.remaining")}</dt><dd>{formatBytes(view.remainingBytes!)}</dd>
      </dl>}
      {view.enabled && (!view.valid || view.legacyActiveUnaccounted || view.exhausted) && <p role="status" className="text-warning">{t(!view.valid ? "upgradeBudget.invalidCurrent" : view.legacyActiveUnaccounted ? "upgradeBudget.legacy" : "upgradeBudget.exhausted")}</p>}
      <p className="text-ink-3">{t("upgradeBudget.week", { start: formatDateTime(view.weekStart), end: formatDateTime(view.resetsAt) })}</p>
      {view.accountingStartedAt && <p className="text-ink-3">{t("upgradeBudget.started", { date: formatDateTime(view.accountingStartedAt) })}</p>}
    </div>}
    <details className="mt-3 border-t border-rule pt-2"><summary className="min-h-11 cursor-pointer text-meta font-medium md:min-h-8">{t("upgradeBudget.configure")}</summary>
      {(view || draft) && <fieldset disabled={blocked} className="mt-2 grid gap-2"><legend className="sr-only">{t("upgradeBudget.configure")}</legend>
        <Toggle id={`${base}-enabled`} label={t("upgradeBudget.enable")} checked={value.enabled} onChange={enabled => { setDraft({ ...value, enabled }); save.reset(); }} />
        <FormField htmlFor={`${base}-limit`} label={t("upgradeBudget.gib")}><TextInput id={`${base}-limit`} type="number" min="0" step="any" disabled={!value.enabled} value={value.gib} onChange={event => { setDraft({ ...value, gib: event.target.value }); save.reset(); }} /></FormField>
      </fieldset>}
      {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("upgradeBudget.modeBlocked")}</p>}
      {conflict && <p role="alert" className="mt-2 text-meta text-warning">{t("upgradeBudget.conflict")}</p>}
      {draft !== null && !payload && <p className="mt-2 text-meta text-warning">{t("upgradeBudget.invalid")}</p>}
      {(view || draft) && <DirtyFormActions dirty={draft !== null} revision={JSON.stringify(value)} busy={busy} label={t("upgradeBudget.configure")} onCancel={() => { setDraft(null); setConflict(false); save.reset(); }} className="mt-2 flex flex-wrap gap-2">
        <Button disabled={blocked || !draft || !payload} onClick={() => { if (!blocked && payload) { pending.current = payload; save.mutate(); } }}>{t(save.isPending ? "upgradeBudget.saving" : "common.save")}</Button>
        <Button variant="ghost" disabled={busy || query.isFetching} onClick={() => void query.refetch()}>{t("upgradeBudget.reload")}</Button>
      </DirtyFormActions>}
      {save.isError && !conflict && <p role="alert" className="mt-2 text-meta text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "upgradeBudget.failed")}</p>}
      {save.isSuccess && draft === null && <p role="status" className="mt-2 text-meta">{t("upgradeBudget.saved")}</p>}
    </details>
  </section>;
}
