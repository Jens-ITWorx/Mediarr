import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { offsiteDraft, offsiteNeedsCredentials, offsitePayload, readOffsiteSettings, type OffsiteSettingsDraft } from "../lib/offsite-backup-settings.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, SelectInput, TextInput, Toggle } from "./ui/index.js";

export function OffsiteBackupSettings({ disabled, recoveryRequired = false }: { disabled: boolean; recoveryRequired?: boolean }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedOffsiteSettings key={JSON.stringify(scope)} scope={scope} disabled={disabled} recoveryRequired={recoveryRequired} />;
}
function ScopedOffsiteSettings({ scope, disabled, recoveryRequired }: { scope: readonly [string, boolean]; disabled: boolean; recoveryRequired: boolean }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode();
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<OffsiteSettingsDraft | null>(null), [conflict, setConflict] = useState(false);
  const pending = useRef<ReturnType<typeof offsitePayload> | null>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const queryKey = ["offsite-backup-settings", ...scope, "admin"];
  const query = useQuery({ queryKey, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("offsiteSettings.invalid"));
      const view = readOffsiteSettings(await api<unknown>("/system/backups/offsite/settings", { signal }));
      signal.throwIfAborted();
      if (!current() || !view) throw new Error(t("offsiteSettings.invalid"));
      return view;
    },
  });
  const view = query.isSuccess && !query.isFetching ? { ...query.data, unavailable: query.data.unavailable || recoveryRequired } : undefined;
  const value = draft ?? (view ? offsiteDraft(view) : null);
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !current() || !mode.mutationsAllowed || disabled || !view?.editable) throw new Error(t("offsiteSettings.failed"));
    const result = readOffsiteSettings(await api<unknown>("/system/backups/offsite/settings", { method: "PUT", body: JSON.stringify(payload) }));
    if (!current() || !result) throw new Error(t("offsiteSettings.invalid"));
    return result;
  }, onSuccess: result => {
    if (!current()) return;
    setDraft(null); setConflict(false); qc.setQueryData(queryKey, result);
    void qc.invalidateQueries({ queryKey: ["backups"] });
  }, onError: error => {
    if (current() && error instanceof ApiRequestError && error.status === 409) {
      setConflict(true); void query.refetch(); void qc.invalidateQueries({ queryKey: ["backups"] });
    }
  } });
  const blocked = disabled || !mode.mutationsAllowed || !view?.editable || !view.keyAvailable || save.isPending;
  const change = (patch: Partial<OffsiteSettingsDraft>) => { if (value) { setDraft({ ...value, ...patch }); save.reset(); } };
  const submit = () => { if (!blocked && view && value && !offsiteNeedsCredentials(value, view)) { pending.current = offsitePayload(value); save.mutate(); } };
  return <details className="mt-3 text-ui" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink-2 md:min-h-0">{t("offsiteSettings.title")}</summary>
    <p className="mt-1 text-meta text-ink-3">{t("offsiteSettings.intro")}</p>
    {conflict && <p role="alert" className="mt-2 text-warning">{t("offsiteSettings.conflict")}</p>}
    {open && query.isFetching && <p role="status" className="mt-2">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={null} code="OFFSITE-SETTINGS" onRetry={() => void query.refetch()} />}
    {view && value && <>
      {view.unavailable && <p role="alert" className="mt-2 text-warning">{t("offsiteSettings.unavailable")}</p>}
      {view.unavailable && view.editable && <div className="mt-2"><Button disabled={blocked} onClick={() => { if (!blocked) { const stopped = { ...value, enabled: false }; setDraft(stopped); pending.current = offsitePayload(stopped); save.mutate(); } }}>{t("offsiteSettings.disable")}</Button></div>}
      {view.source === "environment" && <p className="mt-2 text-meta">{t("offsiteSettings.environment")}</p>}
      {!view.keyAvailable && <p className="mt-2 text-meta">{t("offsiteSettings.noKey")}</p>}
      <p className="mt-2 text-meta text-ink-3">{t(view.settings.enabled && !view.unavailable ? "offsiteSettings.savedEnabled" : "offsiteSettings.savedInactive", { bucket: view.settings.bucket || "—", endpoint: view.settings.endpoint || "—" })}</p>
      <fieldset disabled={blocked} className="mt-3 grid gap-3 sm:grid-cols-2"><legend className="sr-only">{t("offsiteSettings.title")}</legend>
        <div className="sm:col-span-2"><Toggle id={`${base}-enabled`} label={t("offsiteSettings.enabled")} checked={value.enabled} onChange={enabled => change({ enabled })} /></div>
        {(["endpoint", "bucket", "region", "prefix"] as const).map(field => <FormField key={field} htmlFor={`${base}-${field}`} label={t(`offsiteSettings.${field}`)}><TextInput id={`${base}-${field}`} value={value[field]} maxLength={field === "endpoint" ? 2048 : field === "bucket" ? 63 : field === "region" ? 32 : 512} onChange={event => change({ [field]: event.target.value })} autoComplete="off" spellCheck={false} /></FormField>)}
        <FormField htmlFor={`${base}-addressing`} label={t("offsiteSettings.addressing")}><SelectInput id={`${base}-addressing`} value={value.addressing} onChange={event => change({ addressing: event.target.value === "virtual" ? "virtual" : "path" })}><option value="path">{t("offsiteSettings.path")}</option><option value="virtual">{t("offsiteSettings.virtual")}</option></SelectInput></FormField>
        <Toggle id={`${base}-http`} label={t("offsiteSettings.allowHttp")} checked={value.allowHttp} onChange={allowHttp => change({ allowHttp })} />
        {view.editable && (["accessKeyId", "secretAccessKey", "passphrase"] as const).map(field => <FormField key={field} htmlFor={`${base}-${field}`} label={t(`offsiteSettings.${field}`)}><TextInput id={`${base}-${field}`} type="password" value={value[field]} maxLength={field === "accessKeyId" ? 128 : field === "secretAccessKey" ? 256 : 1024} autoComplete="new-password" onChange={event => change({ [field]: event.target.value })} /></FormField>)}
      </fieldset>
      <p role="note" className="mt-3 border-l-2 border-warning pl-3 text-meta">{t("offsiteSettings.keepPassphrases")}</p>
      {view.editable && <p className="mt-2 text-meta text-ink-3">{t(view.credentialsPresent && !view.unavailable ? "offsiteSettings.retained" : "offsiteSettings.credentialsNeeded")}</p>}
      {value.enabled && offsiteNeedsCredentials(value, view) && <p className="mt-2 text-meta text-warning">{t("offsiteSettings.credentialsNeeded")}</p>}
      <div className="mt-3 flex flex-wrap gap-2"><Button disabled={blocked || !draft || offsiteNeedsCredentials(value, view)} onClick={submit}>{t(save.isPending ? "offsiteSettings.saving" : conflict ? "offsiteSettings.retrySave" : "common.save")}</Button><Button variant="ghost" disabled={save.isPending} onClick={() => void query.refetch()}>{t("offsiteSettings.reload")}</Button>{draft && <Button variant="ghost" disabled={save.isPending} onClick={() => { setDraft(null); setConflict(false); save.reset(); }}>{t("common.cancel")}</Button>}</div>
      {save.isError && !conflict && <p role="alert" className="mt-2 text-danger">{t("offsiteSettings.failed")}</p>}
      {save.isSuccess && !draft && <p role="status" className="mt-2">{t("offsiteSettings.saved")}</p>}
    </>}
  </details>;
}
