import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { clientNetworkPayload, currentClientNetworkObservation, emptyClientNetworkDraft, matchesClientNetworkReceipt, readClientNetworkView, type ClientNetworkDraft } from "../lib/client-network-observation.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, TextInput, Toggle } from "./ui/index.js";
import { useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";

export function DownloadClientNetworkObservation({ clientId }: { clientId: string }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedNetwork key={JSON.stringify([clientId, ...scope])} clientId={clientId} scope={scope} />;
}
function ScopedNetwork({ clientId, scope }: { clientId: string; scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite(`client:${clientId}`);
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<ClientNetworkDraft | null>(null), [token, setToken] = useState(""), [cidrText, setCidrText] = useState<string | null>(null);
  const pending = useRef<ReturnType<typeof clientNetworkPayload>>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["client-network-observation", ...scope, "admin", clientId], path = `/download-clients/${encodeURIComponent(clientId)}/vpn`;
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchInterval: open ? 60_000 : false, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current()) throw new Error();
    const result = readClientNetworkView(await api<unknown>(path, { signal })); signal.throwIfAborted();
    if (!current() || !result) throw new Error(); return result;
  } });
  const view = query.isSuccess && !query.isFetching ? query.data : undefined;
  const value = draft ?? (view ? view.config ?? emptyClientNetworkDraft() : null);
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !current() || !mode.mutationsAllowed || !view) throw new Error();
    const result = readClientNetworkView(await write.request(path, { method: "PUT", body: JSON.stringify(payload) }, value => matchesClientNetworkReceipt(value, payload)));
    if (!current() || !result) throw new Error(); return result;
  }, onSuccess: result => { if (current()) { setDraft(null); setToken(""); setCidrText(null); qc.setQueryData(key, result); void qc.invalidateQueries({ queryKey: ["download-clients"] }); } }, onError: () => { if (current()) void query.refetch(); } });
  const observe = useMutation({ mutationFn: async () => {
    if (!current() || !view?.config?.enabled) throw new Error();
    await api<unknown>(`${path}/observe`, { method: "POST" }); if (!current()) throw new Error();
  }, onSettled: () => { if (current()) void query.refetch(); } });
  const busy = save.isPending || observe.isPending || write.pending, blocked = !view || !mode.mutationsAllowed || busy || write.uncertain || !write.readReady;
  useSettingsPanelState(`client:${clientId}`, { dirty: Boolean(draft || token) });
  const observation = view ? currentClientNetworkObservation(view) : null;
  const change = (patch: Partial<ClientNetworkDraft>) => { if (value) { setDraft({ ...value, ...patch }); save.reset(); } };
  return <details className="mt-3 text-ui" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer font-medium md:min-h-0">{t("clientNetwork.title")}</summary>
    <p className="mt-2 text-meta text-ink-3">{t("clientNetwork.intro")}</p>
    <p className="mt-2 text-meta text-warning">{t("clientNetwork.limit")}</p>
    {open && query.isFetching && <p role="status">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={null} code="CLIENT-NETWORK" onRetry={() => void query.refetch()} />}
    {view && value && <>
      {!view.config && <p role="alert" className="mt-2 text-warning">{t("clientNetwork.invalid")}</p>}
      {observation && <p role="status" className="mt-2 text-meta">{t(`clientNetwork.status.${observation.status}`)} · {t(`clientNetwork.reason.${observation.reason}`)}{observation.status !== "disabled" && <> · {formatDateTime(observation.checkedAt)}</>}{observation.ipv4 && <> · IPv4: {observation.ipv4}</>}{observation.ipv6 && <> · IPv6: {observation.ipv6}</>}{observation.ipv6Disabled && <> · {t("clientNetwork.ipv6Disabled")}</>}</p>}
      <p className="mt-2 break-all text-meta text-ink-3">{t("clientNetwork.binding")}: <code>{view.clientBinding}</code> · UUID: <code>{clientId}</code></p>
      <p className="mt-2 text-meta text-ink-3">{t("clientNetwork.ownerSetup")}</p>
      {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("clientNetwork.writeGate")}</p>}
      <fieldset disabled={blocked} className="mt-3 grid gap-3 sm:grid-cols-2"><legend className="sr-only">{t("clientNetwork.title")}</legend>
        <Toggle id={`${base}-enabled`} label={t("clientNetwork.enabled")} checked={value.enabled} onChange={enabled => change({ enabled })} />
        <Toggle id={`${base}-http`} label={t("clientNetwork.allowHttp")} checked={value.allowHttp} onChange={allowHttp => change({ allowHttp })} />
        <FormField htmlFor={`${base}-endpoint`} label={t("clientNetwork.endpoint")}><TextInput id={`${base}-endpoint`} maxLength={2048} value={value.endpoint} autoComplete="off" spellCheck={false} onChange={event => change({ endpoint: event.target.value })} /></FormField>
        <FormField htmlFor={`${base}-process`} label={t("clientNetwork.process")}><TextInput id={`${base}-process`} maxLength={15} value={value.expectedProcessName} autoComplete="off" spellCheck={false} onChange={event => change({ expectedProcessName: event.target.value })} /></FormField>
        <FormField htmlFor={`${base}-ranges`} label={t("clientNetwork.ranges")}><TextInput id={`${base}-ranges`} value={cidrText ?? value.expectedCidrs.join(", ")} autoComplete="off" spellCheck={false} onChange={event => { setCidrText(event.target.value); change({ expectedCidrs: event.target.value.split(/[,\s]+/).filter(Boolean) }); }} /></FormField>
        <FormField htmlFor={`${base}-token`} label={t("clientNetwork.token")}><TextInput id={`${base}-token`} type="password" maxLength={256} autoComplete="new-password" value={token} onChange={event => { setToken(event.target.value); save.reset(); }} /></FormField>
      </fieldset>
      <p className="mt-2 text-meta text-ink-3">{t(view.tokenPresent ? "clientNetwork.tokenRetained" : "clientNetwork.tokenNeeded")}</p>
      <div className="mt-3 flex flex-wrap gap-2"><Button disabled={blocked || !value || !(draft || token) || !clientNetworkPayload(value, token, view.tokenPresent)} onClick={() => { if (!blocked) { pending.current = clientNetworkPayload(value, token, view.tokenPresent); save.mutate(); } }}>{t(save.isPending ? "clientNetwork.saving" : "common.save")}</Button><Button variant="ghost" disabled={!view.config?.enabled || busy || Boolean(draft || token)} onClick={() => observe.mutate()}>{t(observe.isPending ? "clientNetwork.observing" : "clientNetwork.observe")}</Button><Button variant="ghost" disabled={busy} onClick={() => void query.refetch()}>{t("clientNetwork.reload")}</Button>{(draft || token) && <Button variant="ghost" disabled={busy} onClick={() => { setDraft(null); setToken(""); setCidrText(null); save.reset(); }}>{t("common.cancel")}</Button>}</div>
      {save.isError && <p role="alert" className="mt-2 text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "clientNetwork.failed")}</p>}
      {save.isSuccess && !draft && !token && <p role="status">{t("clientNetwork.saved")}</p>}
      {observe.isError && <p role="alert" className="mt-2 text-danger">{t("clientNetwork.observeFailed")}</p>}
    </>}
  </details>;
}
