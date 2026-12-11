import { useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { audiobookAudioPolicyPayload, readAudiobookAudioPolicy } from "../lib/audiobook-audio-facts.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, QueryErrorState, TextInput } from "./ui/index.js";
import { useSettingsPanelState, useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { JobFeedback } from "./JobFeedback.js";
export function AudiobookAudioSettings({ editionId, detailReady }: { editionId: string; detailReady: boolean }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedAudioSettings key={JSON.stringify([editionId, ...scope])} editionId={editionId} detailReady={detailReady} scope={scope} />;
}
function ScopedAudioSettings({ editionId, detailReady, scope }: { editionId: string; detailReady: boolean; scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId(), mode = useObserveMode(), write = useSettingsWrite("audiobook-audio-policy"), analysisWrite = useSettingsWrite(`audiobook-audio:${editionId}`);
  const [open, setOpen] = useState(false), [draft, setDraft] = useState<string | null>(null), [conflict, setConflict] = useState(false), [jobId, setJobId] = useState<string | null>(null);
  const pending = useRef<ReturnType<typeof audiobookAudioPolicyPayload>>(null);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["audiobook-audio-policy", ...scope, "admin"];
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always", queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = readAudiobookAudioPolicy(await api<unknown>("/audiobooks/audio-warning-policy", { signal })); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const view = query.isSuccess && !query.isFetching ? query.data : null;
  const save = useMutation({ mutationFn: async () => {
    const payload = pending.current; pending.current = null;
    if (!payload || !view || !current() || !mode.mutationsAllowed) throw new Error();
    return write.request("/audiobooks/audio-warning-policy", { method: "PUT", body: JSON.stringify(payload) }, (value): value is NonNullable<ReturnType<typeof readAudiobookAudioPolicy>> => { const parsed = readAudiobookAudioPolicy(value); return !!parsed && parsed.minimumBitrateKbps === payload.minimumBitrateKbps; });
  }, onSuccess: () => { if (current()) { setDraft(null); setConflict(false); void query.refetch(); void qc.invalidateQueries({ queryKey: ["audiobook-reps"] }); } }, onError: error => { if (current()) { if (error instanceof ApiRequestError && error.status === 409) setConflict(true); void query.refetch(); } } });
  const analyze = useMutation({ mutationFn: async () => {
    if (!current() || !detailReady || !mode.mutationsAllowed || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(editionId)) throw new Error();
    return analysisWrite.request(`/audiobooks/${encodeURIComponent(editionId)}/audio-analysis`, { method: "POST", body: "{}" }, (value): value is { jobId: string } => !!value && typeof value === "object" && "jobId" in value && typeof value.jobId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.jobId));
  }, onSuccess: value => { if (current()) { qc.removeQueries({ queryKey: ["job-feedback", value.jobId], exact: true, type: "inactive" }); setJobId(value.jobId); } } });
  useSettingsPanelState("audiobook-audio-policy", { dirty: draft !== null });
  const busy = save.isPending || write.pending || write.uncertain, blocked = !view || !write.readReady || !mode.mutationsAllowed || busy;
  const value = draft ?? (view ? String(view.minimumBitrateKbps) : ""), payload = view ? audiobookAudioPolicyPayload(value, view.revision) : null;
  return <div id="audiobook-audio-analysis" className="mt-3 space-y-2">
    <p className="text-meta text-ink-3">{t("audioFacts.scope")}</p>
    <Button variant="secondary" disabled={!detailReady || !mode.mutationsAllowed || !analysisWrite.readReady || analyze.isPending || analysisWrite.pending || analysisWrite.uncertain} onClick={() => analyze.mutate()}>{t(analyze.isPending ? "audioFacts.queueing" : "audioFacts.analyze")}</Button>
    {analyze.isError && <p role="alert" className="text-meta text-danger">{t(analysisWrite.uncertain ? "settingsPanels.uncertain" : "audioFacts.analysisFailed")}</p>}
    {jobId && <JobFeedback jobId={jobId} label={t("heldBack.type.audiobookAudioInspect")} refreshKey="audiobook-reps" />}
    <details onToggle={event => setOpen(event.currentTarget.open)} className="rounded-control border border-rule p-3"><summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("audioFacts.policyTitle")}</summary>
      <p className="mt-2 text-meta text-ink-3">{t("audioFacts.policyScope")}</p>
      {query.isFetching && <p role="status">{t("common.loading")}</p>}{query.isError && <QueryErrorState error={null} code="AUDIO-WARNING" onRetry={() => void query.refetch()} />}
      {conflict && <p role="alert" className="mt-2 text-meta text-warning">{t("audioFacts.conflict")}</p>}
      {view && <fieldset disabled={blocked} className="mt-3"><legend className="sr-only">{t("audioFacts.policyTitle")}</legend><FormField htmlFor={`${base}-floor`} label={t("audioFacts.floor")}><TextInput id={`${base}-floor`} type="number" min="0" max="1024" step="1" value={value} onChange={event => { setDraft(event.target.value); save.reset(); }} /></FormField></fieldset>}
      {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("audioFacts.modeBlocked")}</p>}
      {draft !== null && !payload && <p className="mt-2 text-meta text-warning">{t("audioFacts.invalid")}</p>}
      {(view || draft !== null) && <DirtyFormActions dirty={draft !== null} revision={value} busy={busy} label={t("audioFacts.policyTitle")} onCancel={() => { setDraft(null); setConflict(false); save.reset(); }} className="mt-3 flex flex-wrap gap-2"><Button disabled={blocked || draft === null || !payload} onClick={() => { if (!blocked && payload) { pending.current = payload; save.mutate(); } }}>{t(save.isPending ? "audioFacts.saving" : "common.save")}</Button><Button variant="ghost" disabled={save.isPending || write.pending || query.isFetching} onClick={() => void query.refetch()}>{t("audioFacts.reload")}</Button></DirtyFormActions>}
      {save.isError && !conflict && <p role="alert" className="mt-2 text-meta text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "audioFacts.policyFailed")}</p>}
      {save.isSuccess && draft === null && <p role="status" className="mt-2 text-meta">{t("audioFacts.saved")}</p>}
    </details>
  </div>;
}
