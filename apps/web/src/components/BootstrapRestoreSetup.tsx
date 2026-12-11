import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { formatBytes, formatDateTime, formatNumber } from "../lib/format.js";
import { isBootstrapRestoreStaged, readBootstrapRestoreList, readBootstrapRestorePreview } from "../lib/bootstrap-restore.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SelectInput, TextInput, Toggle } from "./ui/index.js";

export function BootstrapRestoreSetup({ onLockAccount }: { onLockAccount: () => void }) {
  const qc = useQueryClient(), base = useId();
  const [token, setToken] = useState(""), [selected, setSelected] = useState(""), [confirmed, setConfirmed] = useState(false), [staged, setStaged] = useState(false), [unknown, setUnknown] = useState(false);
  const pending = useRef<{ bootstrapToken?: string; name?: string; confirmationToken?: string } | null>(null), confirmation = useRef<string | null>(null), inFlight = useRef(false);
  const request = async (action: "list" | "preview" | "stage") => {
    const body = pending.current; pending.current = null;
    if (!body) throw new Error();
    return api<unknown>(`/auth/restore/${action}`, { method: "POST", body: JSON.stringify(body) });
  };
  const settle = () => { inFlight.current = false; };
  const list = useMutation({ mutationFn: async () => { const result = readBootstrapRestoreList(await request("list")); if (!result) throw new Error(); return result; }, onSettled: settle });
  const preview = useMutation({ mutationFn: async () => {
    const name = selected, result = readBootstrapRestorePreview(await request("preview"), name);
    if (!result) throw new Error(); const { confirmationToken, ...publicPreview } = result; confirmation.current = confirmationToken; return publicPreview;
  }, onSettled: settle });
  const stage = useMutation({ mutationFn: async () => { const result = await request("stage"); if (!isBootstrapRestoreStaged(result)) throw new Error(); return result; }, onSuccess: () => { setStaged(true); setToken(""); confirmation.current = null; }, onError: error => {
    const reason = error instanceof ApiRequestError ? error.apiError.details?.reason : null;
    if (!(error instanceof ApiRequestError) || error.status >= 500 || ["REQUEST_OUTCOME_UNKNOWN", "REQUEST_ALREADY_COMPLETED", "IDEMPOTENCY_CONFLICT"].includes(String(reason))) setUnknown(true);
  }, onSettled: settle });
  const pollsAccounts = staged && (preview.data?.accounts ?? 0) > 0;
  const recovered = useQuery({ queryKey: ["bootstrap-restore-recovery"], enabled: pollsAccounts, retry: false, gcTime: 0, refetchInterval: query => query.state.data === true ? false : pollsAccounts ? 3000 : false, queryFn: async () => {
    const value = await api<{ setupComplete?: unknown }>("/auth/setup-status");
    if (typeof value.setupComplete !== "boolean") throw new Error();
    if (value.setupComplete) { await qc.invalidateQueries({ queryKey: ["session"] }); qc.setQueryData(["setup-status"], { setupComplete: true }); }
    return value.setupComplete;
  } });
  const busy = list.isPending || preview.isPending || stage.isPending;
  const publicPreview = preview.isSuccess && preview.data.name === selected ? preview.data : null;
  const ready = Boolean(publicPreview && confirmation.current && Date.parse(publicPreview.expiresAt) > Date.now() && confirmed && !staged && !unknown);
  const begin = (action: "list" | "preview" | "stage") => {
    if (busy || inFlight.current || staged || action === "stage" && !ready || action !== "list" && !selected) return;
    if (action === "stage" && (!publicPreview || Date.parse(publicPreview.expiresAt) <= Date.now())) { confirmation.current = null; setConfirmed(false); return; }
    const bootstrapToken = token.trim();
    pending.current = { ...(bootstrapToken ? { bootstrapToken } : {}), ...(action !== "list" ? { name: selected } : {}), ...(action === "stage" && confirmation.current ? { confirmationToken: confirmation.current } : {}) };
    inFlight.current = true; setToken("");
    if (action === "list") { confirmation.current = null; setConfirmed(false); preview.reset(); list.mutate(); }
    else if (action === "preview") { confirmation.current = null; setConfirmed(false); preview.reset(); stage.reset(); preview.mutate(); }
    else { onLockAccount(); confirmation.current = null; setConfirmed(false); stage.mutate(); }
  };
  return <section className="w-full rounded-panel border border-rule bg-raised p-6 shadow-e4">
    <h1 className="text-xl font-semibold">{t("bootstrapRestore.title")}</h1>
    <p className="mt-2 text-meta text-ink-2">{t("bootstrapRestore.intro")}</p>
    <p className="mt-2 text-meta text-warning">{t("bootstrapRestore.boundary")}</p>
    {!staged && <>
      <FormField htmlFor={`${base}-token`} label={t("bootstrapRestore.token")}><TextInput id={`${base}-token`} type="password" autoComplete="off" value={token} maxLength={1024} onChange={event => setToken(event.target.value)} disabled={busy} /></FormField>
      <p className="mt-1 text-meta text-ink-3">{t("bootstrapRestore.tokenHint")}</p>
      <Button className="mt-3" variant="secondary" disabled={busy} onClick={() => begin("list")}>{t(list.isPending ? "bootstrapRestore.listing" : "bootstrapRestore.list")}</Button>
      {list.isError && <p role="alert" className="mt-2 text-danger">{t("bootstrapRestore.readFailed")}</p>}
      {list.isSuccess && !list.data.available && <p role="status" className="mt-2 text-meta text-warning">{t("bootstrapRestore.unavailable")}{list.data.reason ? ` ${list.data.reason}` : ""}</p>}
      {list.isSuccess && list.data.available && list.data.backups.length === 0 && <p role="status" className="mt-2 text-meta">{t("bootstrapRestore.empty")}</p>}
      {list.isSuccess && list.data.available && list.data.backups.length > 0 && <>
        <FormField htmlFor={`${base}-backup`} label={t("bootstrapRestore.backup")}><SelectInput id={`${base}-backup`} disabled={busy} value={selected} onChange={event => { setSelected(event.target.value); confirmation.current = null; setConfirmed(false); preview.reset(); stage.reset(); }}><option value="">{t("bootstrapRestore.choose")}</option>{list.data.backups.map(row => <option key={row.name} value={row.name}>{row.name} · {formatDateTime(row.createdAt)} · {formatBytes(row.sizeBytes)}</option>)}</SelectInput></FormField>
        <Button className="mt-3" variant="secondary" disabled={busy || !selected || !list.data.backups.some(row => row.name === selected)} onClick={() => begin("preview")}>{t(preview.isPending ? "bootstrapRestore.previewing" : "bootstrapRestore.preview")}</Button>
      </>}
      {preview.isError && <p role="alert" className="mt-2 text-danger">{t("bootstrapRestore.previewFailed")}</p>}
      {publicPreview && <div className="mt-3 space-y-2 border-t border-rule pt-3">
        <p className="text-meta">{t("bootstrapRestore.accounts", { count: formatNumber(publicPreview.accounts), version: publicPreview.schemaVersion })}</p>
        <p className="break-all text-meta text-ink-3">SHA-256: {publicPreview.sha256}</p>
        <p className="text-meta text-ink-3">{t("bootstrapRestore.expires", { time: formatDateTime(publicPreview.expiresAt) })}</p>
        <Toggle id={`${base}-confirm`} label={t("bootstrapRestore.confirm")} checked={confirmed} onChange={setConfirmed} disabled={busy || unknown} />
        <Button disabled={busy || !ready} onClick={() => begin("stage")}>{t(stage.isPending ? "bootstrapRestore.staging" : "bootstrapRestore.stage")}</Button>
      </div>}
      {stage.isError && !unknown && <p role="alert" className="mt-2 text-danger">{t("bootstrapRestore.stageFailed")}</p>}
      {unknown && <p role="alert" className="mt-2 text-danger">{t("bootstrapRestore.unknown")}</p>}
    </>}
    {staged && <div role="status" className="mt-3 space-y-2"><p className="font-medium">{t("bootstrapRestore.staged")}</p><p className="text-meta text-ink-2">{t("bootstrapRestore.restart")}</p><p className="text-meta text-warning">{t("bootstrapRestore.observe")}</p>{preview.data?.accounts === 0 && <p className="text-meta text-ink-3">{t("bootstrapRestore.noAccounts")}</p>}</div>}
    {(staged || unknown) && <><div className="mt-3 flex flex-wrap gap-2"><Button variant="secondary" disabled={recovered.isFetching} onClick={() => void recovered.refetch()}>{t("bootstrapRestore.checkRestart")}</Button><Button variant="ghost" onClick={() => window.location.reload()}>{t("bootstrapRestore.reloadAfterRestart")}</Button></div>{(pollsAccounts || unknown) && <p role="status" className="mt-2 text-meta text-ink-3">{t(recovered.isError ? "bootstrapRestore.waitingServer" : "bootstrapRestore.waitingAccounts")}</p>}</>}
  </section>;
}
