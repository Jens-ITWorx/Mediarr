import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { digitalReleasePayload, readDigitalReleaseSettings, type DigitalReleaseDraft, type DigitalReleaseSettings } from "../lib/digital-release-reminders.js";
import { t } from "../i18n/messages.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { Button, FormField, QueryErrorState, TextInput, Toggle } from "./ui/index.js";
type Props = { disabled: boolean; disabledReason: string };
export function DigitalReleaseReminders(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedDigitalReleaseReminders key={JSON.stringify(scope)} {...props} scope={scope} />;
}
function ScopedDigitalReleaseReminders({ disabled, disabledReason, scope }: Props & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite("digital-release-reminders");
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<DigitalReleaseDraft | null>(null), [conflict, setConflict] = useState(false);
  const pending = useRef<ReturnType<typeof digitalReleasePayload>>(null), lock = useRef(false), live = useRef(false);
  const key = ["digital-release-reminders", ...scope, "admin"], path = "/notifications/digital-release-reminders";
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" && qc.getQueryState(["session"])?.fetchStatus === "idle" && !qc.getQueryState(["session"])?.isInvalidated;
  const fresh = (key: readonly unknown[]) => { const state = qc.getQueryState(key); return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated; };
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => { if (!current()) throw new Error(); const result = readDigitalReleaseSettings(await api<unknown>(path, { signal })); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result; } });
  const view = current() && query.isSuccess && !query.isFetching ? query.data : null;
  const value = draft ?? (view ? { enabled: view.enabled, region: view.region, revision: view.revision } : null), payload = value ? digitalReleasePayload(value) : null;
  live.current = mode.mutationsAllowed && write.readReady && !disabled;
  const routingReady = () => fresh(["notification-rules"]) && fresh(["notification-event-classes"]) && fresh(["notification-targets"]);
  const save = useMutation({ mutationFn: async () => { const input = pending.current; pending.current = null; if (!input || !current() || !live.current || !fresh(key) || !routingReady() || qc.getQueryData<DigitalReleaseSettings>(key)?.revision !== input.expectedRevision) throw new Error();
    return write.request(path, { method: "PUT", body: JSON.stringify(input) }, (result): result is DigitalReleaseSettings => { const parsed = readDigitalReleaseSettings(result); return !!parsed && parsed.enabled === input.enabled && parsed.region === input.region; });
  }, onSuccess: () => { setDraft(null); setConflict(false); void query.refetch(); }, onError: error => { if (current()) { setConflict(error instanceof ApiRequestError && error.status === 409); void query.refetch(); } }, onSettled: () => { lock.current = false; } });
  const busy = save.isPending || write.pending || write.uncertain, ready = !!view && fresh(key) && current(), staleDraft = !!draft && !!view && draft.revision !== view.revision;
  const allowed = ready && live.current && routingReady() && !busy && !!draft && !!payload && !staleDraft;
  function change(patch: Partial<Pick<DigitalReleaseDraft, "enabled" | "region">>) { if (!value || !ready || busy) return; setDraft({ ...value, ...patch }); setConflict(false); save.reset(); }
  return <details id="digital-release-reminders" className="mt-6 rounded-control border border-rule p-3" onToggle={event => setOpen(event.currentTarget.open)}><summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("digitalReminder.title")}</summary><p className="mt-2 text-meta text-ink-2">{t("digitalReminder.scope")}</p><p className="mt-2 text-meta text-ink-3">{t("digitalReminder.routing")}</p><details className="mt-2 text-meta text-ink-3"><summary className="min-h-11 cursor-pointer md:min-h-0">{t("digitalReminder.evidenceTitle")}</summary><p className="mt-2">{t("digitalReminder.evidence")}</p></details>
    {query.isFetching && <p role="status" className="mt-3">{t("common.loading")}</p>}{query.isError && <QueryErrorState error={null} code="DIGITAL-RELEASE-SETTINGS" onRetry={() => void query.refetch()} />}
    {view ? <><p className="mt-3 text-meta text-ink-2">{t(view.enabled ? "digitalReminder.savedOn" : "digitalReminder.savedOff", { region: view.region })}</p>{!view.notificationsEnabled && <p role="status" className="mt-2 text-meta text-warning">{t("digitalReminder.notificationsOff")}</p>}</> : open && !query.isFetching && <p role="status" className="mt-3 text-meta text-warning">{t("digitalReminder.unknown")}</p>}
    {value && <fieldset disabled={!ready || busy} className="mt-3 grid gap-3 sm:grid-cols-2"><legend className="sr-only">{t("digitalReminder.title")}</legend><Toggle id={`${base}-enabled`} label={t("digitalReminder.enable")} checked={value.enabled} onChange={enabled => change({ enabled })} /><FormField htmlFor={`${base}-region`} label={t("digitalReminder.region")}><TextInput id={`${base}-region`} value={value.region} maxLength={2} autoComplete="off" onChange={event => change({ region: event.target.value.toUpperCase() })} /></FormField></fieldset>}
    {draft && !payload && <p role="status" className="mt-2 text-meta text-warning">{t("digitalReminder.invalid")}</p>}
    {(view || draft) && <DirtyFormActions dirty={draft !== null} busy={busy} revision={JSON.stringify(draft)} label={t("digitalReminder.title")} onCancel={() => { setDraft(null); setConflict(false); save.reset(); }} className="mt-3 flex flex-wrap gap-3"><Button disabled={!allowed} onClick={() => { if (!allowed || !payload || lock.current) return; pending.current = payload; lock.current = true; save.mutate(); }}>{t(save.isPending ? "settings.form.saving" : "common.save")}</Button><Button variant="ghost" disabled={busy || query.isFetching} onClick={() => void query.refetch()}>{t("digitalReminder.reload")}</Button></DirtyFormActions>}
    {(staleDraft || conflict) && <div className="mt-3 text-meta text-warning" role="alert"><p>{t("digitalReminder.conflict")}</p>{staleDraft && view && draft && <Button variant="ghost" disabled={busy || !ready} onClick={() => { setDraft({ ...draft, revision: view.revision }); setConflict(false); save.reset(); }}>{t("digitalReminder.acceptBaseline")}</Button>}</div>}
    {(!mode.mutationsAllowed || disabled) && <p className="mt-3 text-meta text-warning">{disabled && disabledReason ? disabledReason : t("digitalReminder.modeBlocked")}</p>}
    {save.isError && !conflict && <p role="alert" className="mt-3 text-meta text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "digitalReminder.failed")}</p>}
    {save.isSuccess && !draft && <p role="status" className="mt-3 text-ui">{t("digitalReminder.saved")}</p>}
  </details>;
}
