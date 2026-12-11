import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ClientRow } from "@mediarr/contracts/list-responses";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { clientSpeedModePayload, readClientSpeedMode } from "../lib/client-speed-mode.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, Toggle } from "./ui/index.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { JobFeedback } from "./JobFeedback.js";
import { isTerminalJobStatus } from "../lib/background-jobs.js";
type SpeedDisplay = { supported: false } | Omit<Extract<NonNullable<ReturnType<typeof readClientSpeedMode>>, { supported: true }>, "previewToken">;

export function ClientSpeedMode({ clientId, name, readReady }: { clientId: string; name: string; readReady: boolean }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedSpeedMode key={JSON.stringify([clientId, ...scope])} clientId={clientId} name={name} readReady={readReady && session.fetchStatus === "idle"} scope={scope} />;
}
function ScopedSpeedMode({ clientId, name, readReady, scope }: { clientId: string; name: string; readReady: boolean; scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), observe = useObserveMode(), mode = useRuntimeMode(), write = useSettingsWrite(`client-speed-mode:${clientId}`);
  const [reading, setReading] = useState(false), [error, setError] = useState<unknown>(null), [expired, setExpired] = useState(false);
  const [display, setDisplay] = useState<SpeedDisplay | null>(null);
  const [jobId, setJobId] = useState<string | null>(null), [requested, setRequested] = useState<boolean | null>(null);
  const receipt = useRef<string | null>(null), pending = useRef<ReturnType<typeof clientSpeedModePayload>>(null), controller = useRef<AbortController | null>(null), alive = useRef(true);
  const readInFlight = useRef(false);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryState(["session"])?.fetchStatus === "idle" && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const clientKey = ["download-clients", ...scope];
  const currentClient = () => {
    const state = qc.getQueryState(clientKey), client = qc.getQueryData<{ clients: ClientRow[] }>(clientKey)?.clients.find(row => row.id === clientId);
    return current() && readReady && state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && client?.enabled === true && client.capabilities?.supportsAlternativeSpeedLimits === true;
  };
  // Observe JobFeedback's existing request stream; this observer adds no network polling.
  const job = useQuery<{ status: string }>({ queryKey: ["job-feedback", jobId], queryFn: () => api<{ status: string }>(`/jobs/${encodeURIComponent(jobId!)}`), enabled: false, retry: false });
  const jobPending = jobId !== null && (job.isError || !isTerminalJobStatus(job.data?.status));
  useEffect(() => { alive.current = true; return () => { alive.current = false; controller.current?.abort(); receipt.current = null; }; }, []);
  useEffect(() => {
    if (!display?.supported) return;
    const timer = setTimeout(() => { receipt.current = null; setExpired(true); }, Math.max(0, Date.parse(display.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [display?.supported ? display.expiresAt : null]);
  const read = async () => {
    if (!currentClient() || readInFlight.current || write.pending || jobPending) return;
    controller.current?.abort(); const request = new AbortController(); controller.current = request;
    readInFlight.current = true;
    setReading(true); setError(null); receipt.current = null; setExpired(false);
    try {
      const result = readClientSpeedMode(await api<unknown>(`/download-clients/${encodeURIComponent(clientId)}/speed-mode/preview`, { method: "POST", body: "{}", signal: request.signal }));
      request.signal.throwIfAborted(); if (!current()) return; if (!currentClient()) throw new Error(t("clientSpeedMode.changed")); if (!result) throw new Error();
      if (result.supported) { const { previewToken, ...view } = result; receipt.current = previewToken; setDisplay(view); }
      else { setDisplay(result); void qc.invalidateQueries({ queryKey: clientKey, exact: true }); }
    } catch (failure) { if (!request.signal.aborted && current()) { setDisplay(null); setError(failure); } }
    finally { if (controller.current === request) { readInFlight.current = false; if (alive.current) setReading(false); } }
  };
  const setMode = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !currentClient() || !display?.supported || expired || Date.parse(display.expiresAt) <= Date.now() || !observe.mutationsAllowed || !mode.normal || jobPending) throw new Error();
    const result = await write.request(`/download-clients/${encodeURIComponent(clientId)}/speed-mode`, { method: "POST", body: JSON.stringify(payload) }, (value): value is { jobId: string } => !!value && typeof value === "object" && "jobId" in value && typeof value.jobId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.jobId));
    return { ...result, requested: payload.enabled };
  }, onSuccess: result => { if (current()) { qc.removeQueries({ queryKey: ["job-feedback", result.jobId], exact: true, type: "inactive" }); setRequested(result.requested); setJobId(result.jobId); } }, onError: failure => { if (current()) { receipt.current = null; setExpired(true); setError(failure); } } });
  const busy = reading || setMode.isPending || write.pending;
  const limit = (value: number | null) => value === null ? t("status.unknown") : value === 0 ? t("clientSpeedMode.unlimited") : `${formatBytes(value)}/s`;
  return <details className="mt-2 rounded-control border border-rule p-2" aria-label={t("clientSpeedMode.forClient", { name })}>
    <summary className="min-h-11 cursor-pointer text-meta font-medium md:min-h-8">{t("clientSpeedMode.title")}</summary>
    <p className="my-2 max-w-prose text-meta text-ink-3">{t("clientSpeedMode.scope")}</p>
    <Button variant="secondary" disabled={!readReady || busy || jobPending} onClick={() => void read()}>{t(reading ? "clientSpeedMode.reading" : "clientSpeedMode.read")}</Button>
    {display?.supported === false && <p role="status" className="mt-2 text-meta text-ink-3">{t("clientSpeedMode.unsupported")}</p>}
    {display?.supported && <div className="mt-2 space-y-1 text-meta">
      <p>{t("clientSpeedMode.limits", { download: limit(display.downloadBytesPerSecond), upload: limit(display.uploadBytesPerSecond) })}</p>
      <p className="text-ink-3">{t("clientSpeedMode.observed", { date: formatDateTime(display.observedAt) })}</p>
      <Toggle id={`client-speed-${clientId}`} label={t("clientSpeedMode.enabled")} checked={display.enabled} disabled={!readReady || busy || jobPending || expired || !receipt.current || !write.readReady || write.uncertain || !observe.mutationsAllowed || !mode.normal} onChange={enabled => {
        const payload = clientSpeedModePayload(receipt.current, enabled, display.expiresAt);
        if (payload && currentClient() && !busy && !jobPending && !expired && write.readReady && !write.uncertain && observe.mutationsAllowed && mode.normal && enabled !== display.enabled) { pending.current = payload; receipt.current = null; setMode.mutate(); }
      }} />
      {expired && <p role="status" className="text-warning">{t("clientSpeedMode.expired")}</p>}
    </div>}
    {(!observe.mutationsAllowed || !mode.normal) && <p className="mt-2 text-meta text-warning">{t("clientSpeedMode.modeBlocked")}</p>}
    {error !== null && <QueryErrorState error={error} code="CLIENT-SPEED-MODE" {...(!jobPending && !busy ? { onRetry: () => void read() } : {})} />}
    {error instanceof ApiRequestError && error.status === 409 && <p className="text-meta text-warning">{t("clientSpeedMode.changed")}</p>}
    {write.uncertain && <p role="alert" className="mt-2 text-meta text-warning">{t("settingsPanels.uncertain")}</p>}
    {jobId && <div className="mt-2"><p className="text-meta text-ink-3">{t(requested ? "clientSpeedMode.requestedOn" : "clientSpeedMode.requestedOff")}</p><JobFeedback jobId={jobId} label={t("heldBack.type.clientSpeedMode")} refreshKey="download-clients" /></div>}
  </details>;
}
