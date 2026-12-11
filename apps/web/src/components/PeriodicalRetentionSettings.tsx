import { useEffect, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { periodicalRetentionDraft, periodicalRetentionPayload, readPeriodicalArchiveTargets, readPeriodicalRetention, readPeriodicalRetentionPreview, type PeriodicalRetentionDraft } from "../lib/periodical-retention.js";
import { t } from "../i18n/messages.js";
import { ChoiceInput, Button, FormField, QueryErrorState, SelectInput, TextInput } from "./ui/index.js";
import { JobFeedback } from "./JobFeedback.js";

export function PeriodicalRetentionSettings({ publicationId }: { publicationId: string }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedRetention key={JSON.stringify([publicationId, ...scope])} publicationId={publicationId} scope={scope} />;
}
function ScopedRetention({ publicationId, scope }: { publicationId: string; scope: readonly [string, boolean] }) {
  const base = useId(), qc = useQueryClient(), mode = useObserveMode();
  const handoff = typeof window !== "undefined" && window.location.hash === "#periodical-retention-archive";
  const [open, setOpen] = useState(handoff), [draft, setDraft] = useState<PeriodicalRetentionDraft | null>(null), [confirmed, setConfirmed] = useState<string | null>(null), [jobId, setJobId] = useState<string | null>(null);
  const [archiveHint, setArchiveHint] = useState(handoff);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["periodical-retention", ...scope, "admin", publicationId];
  const query = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, refetchOnWindowFocus: "always",
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("periodicalRetention.invalid"));
      const value = readPeriodicalRetention(await api<unknown>(`/periodicals/${encodeURIComponent(publicationId)}?limit=1&offset=0`, { signal }), publicationId);
      signal.throwIfAborted(); if (!current() || !value) throw new Error(t("periodicalRetention.invalid")); return value;
    },
  });
  const targets = useQuery({ queryKey: ["periodical-archive-targets", ...scope, "admin", publicationId], enabled: open, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("periodicalRetention.invalid"));
      const value = readPeriodicalArchiveTargets(await api<unknown>(`/periodicals/${encodeURIComponent(publicationId)}/archive-targets`, { signal }));
      signal.throwIfAborted(); if (!current() || !value) throw new Error(t("periodicalRetention.invalid")); return value;
    },
  });
  const view = query.isSuccess && !query.isFetching ? query.data : undefined;
  const saved = view ? periodicalRetentionDraft(view) : null;
  const value = draft ?? (saved && archiveHint && saved.mode === "keep" ? { ...saved, mode: "archive" as const } : saved);
  const knownTargets = targets.isSuccess && !targets.isFetching ? targets.data.targets : [];
  const payload = value ? periodicalRetentionPayload(value, knownTargets) : null;
  const context = view && payload ? JSON.stringify({ publicationId, revision: view.retentionRevision, payload }) : null;
  const preview = useMutation({ mutationFn: async (input: { context: string; payload: NonNullable<typeof payload> }) => {
    if (!current() || input.payload.retentionKeepLatest === null) throw new Error(t("periodicalRetention.invalid"));
    const params = new URLSearchParams({ keepLatest: String(input.payload.retentionKeepLatest), action: input.payload.retentionAction, ...(input.payload.archiveRootFolderId ? { archiveRootFolderId: input.payload.archiveRootFolderId } : {}) });
    const result = readPeriodicalRetentionPreview(await api<unknown>(`/periodicals/${encodeURIComponent(publicationId)}/retention-preview?${params}`), input.payload);
    if (!current() || !result) throw new Error(t("periodicalRetention.invalid")); return result;
  } });
  const previewCurrent = Boolean(context && preview.isSuccess && preview.variables?.context === context);
  const readable = Boolean(open && view && (value?.mode !== "archive" || targets.isSuccess && !targets.isFetching));
  const editable = readable && mode.mutationsAllowed;
  const confirmation = editable && context && (payload?.retentionKeepLatest === null || previewCurrent) ? JSON.stringify({ context, preview: previewCurrent ? preview.data : "keep-all", actor: scope[0], targets: knownTargets }) : null;
  useEffect(() => { if (!editable) setConfirmed(null); if (!readable) preview.reset(); }, [editable, readable]);
  const save = useMutation({ mutationFn: async () => {
    if (!current() || !editable || !payload || !confirmation || confirmed !== confirmation) throw new Error(t("periodicalRetention.invalid"));
    const result = await api<{ publication: unknown; retentionJobId?: unknown }>(`/periodicals/${encodeURIComponent(publicationId)}`, { method: "PUT", body: JSON.stringify(payload) });
    const parsed = readPeriodicalRetention(result, publicationId);
    if (!current() || !parsed || parsed.retentionAction !== payload.retentionAction || parsed.retentionKeepLatest !== payload.retentionKeepLatest || parsed.archiveRootFolderId !== payload.archiveRootFolderId || result.retentionJobId !== undefined && (typeof result.retentionJobId !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(result.retentionJobId)) || payload.retentionAction === "archive" && !result.retentionJobId) throw new Error(t("periodicalRetention.invalid"));
    return { publication: parsed, jobId: typeof result.retentionJobId === "string" ? result.retentionJobId : null };
  }, onSuccess: result => { if (!current()) return; setDraft(null); setArchiveHint(false); setConfirmed(null); preview.reset(); setJobId(result.jobId); qc.setQueryData(key, result.publication); }, onSettled: () => { if (current()) { void qc.invalidateQueries({ queryKey: key }); void qc.invalidateQueries({ queryKey: ["periodicals", publicationId] }); void qc.invalidateQueries({ queryKey: ["periodicals"] }); } } });
  const busy = preview.isPending || save.isPending;
  const change = (patch: Partial<PeriodicalRetentionDraft>) => { if (value) { setDraft({ ...value, ...patch }); setArchiveHint(false); setConfirmed(null); preview.reset(); save.reset(); } };
  return <details id="periodical-retention-archive" open={open} className="rounded-panel border border-rule p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("periodicalRetention.title")}</summary>
    <p className="mt-2 text-meta text-ink-3">{t("periodicalRetention.intro")}</p>
    {open && query.isFetching && <p role="status">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={query.error} onRetry={() => void query.refetch()} code="PERIODICAL-RETENTION" />}
    {view && value && <>
      <p className="mt-2 text-meta text-ink-3">{view.retentionKeepLatest === null ? t("periodicalRetention.savedKeepAll") : t("periodicalRetention.savedRule", { count: formatNumber(view.retentionKeepLatest), action: t(view.retentionAction === "archive" ? "periodicalRetention.archive" : "periodicalRetention.remove") })}</p>
      {!mode.mutationsAllowed && <p className="mt-2 text-meta text-warning">{t("periodicalRetention.writeGate")}</p>}
      <fieldset className="mt-3 grid gap-3 sm:grid-cols-2" disabled={busy}><legend className="sr-only">{t("periodicalRetention.title")}</legend>
        <FormField label={t("periodicalRetention.action")} htmlFor={`${base}-action`}><SelectInput id={`${base}-action`} value={value.mode} onChange={event => change({ mode: event.target.value === "archive" ? "archive" : event.target.value === "recycle" ? "recycle" : "keep" })}><option value="keep">{t("periodicalRetention.keepAll")}</option><option value="recycle">{t("periodicalRetention.remove")}</option><option value="archive">{t("periodicalRetention.archive")}</option></SelectInput></FormField>
        {value.mode !== "keep" && <FormField label={t("periodicalRetention.keepLatest")} htmlFor={`${base}-keep`}><TextInput id={`${base}-keep`} type="number" min="1" max="10000" step="1" value={value.keep} onChange={event => change({ keep: event.target.value })} /></FormField>}
        {value.mode === "archive" && <FormField label={t("periodicalRetention.target")} htmlFor={`${base}-target`}><SelectInput id={`${base}-target`} value={value.archiveRootFolderId} onChange={event => change({ archiveRootFolderId: event.target.value })}><option value="">{t("periodicalRetention.chooseTarget")}</option>{knownTargets.map(target => <option key={target.id} value={target.id}>{target.label || target.id}</option>)}</SelectInput></FormField>}
      </fieldset>
      {value.mode === "archive" && targets.isError && <QueryErrorState error={targets.error} onRetry={() => void targets.refetch()} code="PERIODICAL-ARCHIVE-TARGETS" />}
      {value.mode === "archive" && targets.isSuccess && knownTargets.length === 0 && <p role="status" className="mt-2 text-meta text-warning">{t("periodicalRetention.noTargets")}</p>}
      {targets.isSuccess && targets.data.incomplete && value.mode === "archive" && <p className="mt-2 text-meta text-warning">{t("periodicalRetention.targetsPartial")}</p>}
      {!payload && <p className="mt-2 text-meta text-warning">{t("periodicalRetention.invalidChoice")}</p>}
      {value.mode === "keep" ? <p className="mt-3 text-meta">{t("periodicalRetention.keepMeaning")}</p> : <div className="mt-3"><Button disabled={!readable || !payload || !context || busy} onClick={() => { if (payload && context) { setConfirmed(null); preview.mutate({ payload, context }); } }}>{t(preview.isPending ? "periodicalRetention.previewing" : "periodicalRetention.preview")}</Button></div>}
      {preview.isError && <QueryErrorState error={preview.error} {...(payload && context ? { onRetry: () => preview.mutate({ payload, context }) } : {})} code="PERIODICAL-RETENTION-PREVIEW" />}
      {previewCurrent && preview.data && <div role="status" className="mt-3 grid gap-1 text-meta"><p>{t("periodicalRetention.previewCounts", { count: formatNumber(preview.data.candidateCount), bytes: preview.data.bytes === null ? t("periodicalRetention.sizeUnknown") : formatBytes(preview.data.bytes), protected: formatNumber(preview.data.protectedCount), review: formatNumber(preview.data.needsReviewCount) })}</p><p className="text-ink-3">{t("periodicalRetention.registeredEstimate")}</p>{preview.data.incomplete && <p className="text-warning">{t("periodicalRetention.rowsPartial")}</p>}{preview.data.rows.length > 0 && <details><summary className="cursor-pointer">{t("periodicalRetention.showIssues")}</summary><ul className="mt-1 list-inside list-disc">{preview.data.rows.map(row => <li key={row.issueId}>{row.title}</li>)}</ul></details>}</div>}
      {confirmation && <label className="mt-3 flex min-h-11 items-start gap-2 text-meta"><ChoiceInput type="checkbox" className="mt-1" disabled={busy} checked={confirmed === confirmation} onChange={event => setConfirmed(event.target.checked ? confirmation : null)} />{t("periodicalRetention.confirm")}</label>}
      <div className="mt-3 flex flex-wrap gap-2"><Button disabled={busy || !editable || !confirmation || confirmed !== confirmation} onClick={() => save.mutate()}>{t(save.isPending ? "periodicalRetention.saving" : "periodicalRetention.saveApply")}</Button><Button variant="ghost" disabled={busy} onClick={() => void query.refetch()}>{t("periodicalRetention.reload")}</Button></div>
      {save.isError && <p role="alert" className="mt-2 text-meta text-danger">{t("periodicalRetention.saveUnknown")}</p>}
      {save.isSuccess && <p role="status" className="mt-2 text-meta">{t("periodicalRetention.saved")}</p>}
    </>}
    {jobId && <JobFeedback jobId={jobId} label="periodicals.archive-retention" refreshKey="periodicals" secondRefreshKey="periodical-retention" />}
  </details>;
}
