import { useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { arrBackupBase64, readArrBackupApplied, readArrBackupPreview, validArrBackupFile, type ArrBackupApp } from "../lib/arr-backup-migration.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { FileInput, Button, FormField, SectionLabel, SelectInput, Toggle } from "./ui/index.js";
type Props = { validatePlan: (value: unknown) => boolean; renderPlan: (plan: unknown, reportId: string) => ReactNode };
export function ArrBackupMigration(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedBackup key={JSON.stringify(scope)} {...props} scope={scope} />;
}
function ScopedBackup({ validatePlan, renderPlan, scope }: Props & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode();
  const [app, setApp] = useState<ArrBackupApp>("radarr"), [native, setNative] = useState(false), [file, setFile] = useState<File | null>(null), [applyFile, setApplyFile] = useState<File | null>(null), [confirmed, setConfirmed] = useState(false), [previewCurrent, setPreviewCurrent] = useState(false);
  const previewInput = useRef<HTMLInputElement>(null), applyInput = useRef<HTMLInputElement>(null);
  const pending = useRef<{ file: File; app: ArrBackupApp; native: boolean; reportId?: string } | null>(null), inFlight = useRef(false);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const request = async (apply: boolean) => {
    const input = pending.current; pending.current = null;
    if (!input || !current() || apply && !mode.mutationsAllowed) throw new Error();
    const zipBase64 = await arrBackupBase64(input.file);
    if (!current() || apply && !mode.mutationsAllowed) throw new Error();
    return { value: await api<unknown>(`/migration/arr/backup/${apply ? "apply" : "preview"}`, { method: "POST", body: JSON.stringify({ app: input.app, zipBase64, ...(input.native ? { arrSizePolicy: "native-reviewed" } : {}), ...(input.reportId ? { reportId: input.reportId } : {}) }) }), input };
  };
  const refresh = () => { inFlight.current = false; if (current()) void qc.invalidateQueries({ queryKey: ["migration-reports"] }); };
  const preview = useMutation({ mutationFn: async () => {
    const { value, input } = await request(false), result = readArrBackupPreview(value, input.app, validatePlan);
    if (!current() || !result) throw new Error(); return result;
  }, onSuccess: () => { if (current()) { setPreviewCurrent(true); setConfirmed(false); } }, onSettled: refresh });
  const apply = useMutation({ mutationFn: async () => {
    const { value, input } = await request(true), result = readArrBackupApplied(value, input.app, input.reportId ?? "", validatePlan);
    if (!current() || !result) throw new Error(); return result;
  }, onSettled: refresh });
  const busy = preview.isPending || apply.isPending;
  const clear = () => { if (busy || inFlight.current) return; pending.current = null; setPreviewCurrent(false); setConfirmed(false); setApplyFile(null); if (applyInput.current) applyInput.current.value = ""; preview.reset(); apply.reset(); };
  const submitPreview = () => {
    if (!file || !validArrBackupFile(file) || busy || inFlight.current || !current()) return;
    clear(); pending.current = { file, app, native }; inFlight.current = true; setFile(null); if (previewInput.current) previewInput.current.value = ""; preview.mutate();
  };
  const submitApply = () => {
    if (!applyFile || !validArrBackupFile(applyFile) || !previewCurrent || !preview.data || !confirmed || busy || inFlight.current || !current() || !mode.mutationsAllowed) return;
    pending.current = { file: applyFile, app, native, reportId: preview.data.reportId }; inFlight.current = true; setPreviewCurrent(false); setConfirmed(false); setApplyFile(null); if (applyInput.current) applyInput.current.value = ""; apply.mutate();
  };
  return <section id="migration-backup-zip" className="mt-8 scroll-mt-6">
    <SectionLabel>{t("arrBackup.title")}</SectionLabel>
    <p className="mt-2 text-ui text-ink-3">{t("arrBackup.intro")}</p>
    <p className="mt-2 text-meta text-ink-3">{t("arrBackup.scope")}</p>
    <fieldset disabled={busy} className="mt-3 grid gap-3 sm:grid-cols-2"><legend className="sr-only">{t("arrBackup.title")}</legend>
      <FormField htmlFor={`${base}-app`} label={t("arrBackup.source")}><SelectInput id={`${base}-app`} value={app} onChange={event => { clear(); setFile(null); if (previewInput.current) previewInput.current.value = ""; setApp(event.target.value === "sonarr" ? "sonarr" : "radarr"); }}><option value="radarr">Radarr</option><option value="sonarr">Sonarr</option></SelectInput></FormField>
      <FormField htmlFor={`${base}-file`} label={t("arrBackup.file")}><FileInput ref={previewInput} id={`${base}-file`}  accept=".zip,application/zip" className="min-h-11 w-full min-w-0 text-ui" onChange={event => { clear(); setFile(event.target.files?.[0] ?? null); }} /></FormField>
      <div className="sm:col-span-2"><Toggle id={`${base}-native`} label={t("arrBackup.native")} checked={native} onChange={value => { clear(); setNative(value); }} /></div>
    </fieldset>
    <p className="mt-2 text-meta text-warning">{t("arrBackup.nativeLimits")}</p>
    <p className="mt-2 text-meta text-ink-3">{t("arrBackup.limits")}</p>
    {file && <p className="mt-2 break-all text-meta">{file.name} · {formatBytes(file.size)}{!validArrBackupFile(file) && <> · {t("arrBackup.invalidFile")}</>}</p>}
    <Button className="mt-3" variant="secondary" disabled={busy || !validArrBackupFile(file)} onClick={submitPreview}>{t(preview.isPending ? "arrBackup.previewing" : "migration.preview")}</Button>
    {preview.isError && <p role="alert" className="mt-2 text-danger">{t("arrBackup.previewFailed")}</p>}
    {previewCurrent && preview.data && <>
      {renderPlan(preview.data.plan, preview.data.reportId)}
      <p className="mt-3 text-meta text-ink-3">{t("arrBackup.reupload")}</p>
      <fieldset disabled={busy} className="mt-3 space-y-3"><legend className="sr-only">{t("arrBackup.applyTitle")}</legend>
        <FormField htmlFor={`${base}-apply-file`} label={t("arrBackup.sameFile")}><FileInput ref={applyInput} id={`${base}-apply-file`}  accept=".zip,application/zip" className="min-h-11 w-full min-w-0 text-ui" onChange={event => { setApplyFile(event.target.files?.[0] ?? null); setConfirmed(false); }} /></FormField>
        <Toggle id={`${base}-confirm`} label={t("arrBackup.confirm")} checked={confirmed} onChange={setConfirmed} />
        <Button disabled={!mode.mutationsAllowed || !validArrBackupFile(applyFile) || !confirmed} onClick={submitApply}>{t("migration.apply")}</Button>
      </fieldset>
    </>}
    {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("arrBackup.modeBlocked")}</p>}
    {apply.isPending && <p role="status" className="mt-2">{t("arrBackup.applying")}</p>}
    {apply.isError && <p role="alert" className="mt-2 text-danger">{t("arrBackup.applyFailed")}</p>}
    {apply.isSuccess && <p role="status" className="mt-2">{t("arrBackup.applied", { created: formatNumber(apply.data.created), merged: formatNumber(apply.data.merged), skipped: formatNumber(apply.data.skipped), failed: formatNumber(apply.data.failed) })}</p>}
  </section>;
}
