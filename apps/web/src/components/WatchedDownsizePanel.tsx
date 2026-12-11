import { useEffect, useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api, ApiRequestError } from "../lib/api.js";
import { canRetainCachedQueryData } from "../lib/cached-read.js";
import { formatBytes, formatDateTime, formatNumber } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { downsizePayload, isDownsizeRetirement, readDownsizePreview, readDownsizeProfiles, readDownsizeProposals, readDownsizeSettings, type DownsizeDraft, type DownsizePreview, type DownsizeProfile, type DownsizeProposal, type DownsizeSettings } from "../lib/watched-downsize.js";
import { confirmAction } from "./ConfirmHost.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { JobFeedback } from "./JobFeedback.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { Button, FormField, QueryErrorState, SelectInput, Toggle } from "./ui/index.js";

export function DownsizeFileReview({ view }: { view: DownsizePreview }) {
  return <div className="mt-3 space-y-3">
    <p className="text-ui font-medium [overflow-wrap:anywhere]">{view.title}</p>
    <dl className="grid gap-3 rounded-control border border-rule p-3 text-meta sm:grid-cols-2">{[{ kind: "source" as const, file: view.sourceFile }, { kind: "target" as const, file: view.targetFile }].map(({ kind, file }) => <div key={kind}><dt className="font-medium text-ink">{t(kind === "source" ? "downsize.sourceFile" : "downsize.targetFile")}</dt><dd className="mt-1 space-y-1 [overflow-wrap:anywhere]">{file ? <><p>{file.fileName ?? t("downsize.nameUnknown")}</p><p>{formatBytes(file.bytes)} · {file.width} × {file.height} · {file.importQualityClaim ?? t("downsize.claimUnknown")}</p><p>{t("downsize.analyzed", { at: formatDateTime(file.analyzedAt) })}</p></> : t("downsize.noTarget")}</dd></div>)}</dl>
    <p className="text-meta text-ink-3">{t("downsize.watchProof")}</p>
    <p className="text-meta text-warning">{t("downsize.diskScope")}</p>
    {view.state === "ready-to-review-retirement" && <p className="text-ui">{t("downsize.smallerCopy", { bytes: formatBytes(view.copySizeReductionBytes) })}</p>}
  </div>;
}
export function WatchedDownsizePanel() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedDownsizePanel key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedDownsizePanel({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), base = useId();
  const [open, setOpen] = useState(false), [profileId, setProfileId] = useState(""), [blocked, setBlocked] = useState(false);
  const key = ["watched-downsize-profiles", ...scope, "admin"];
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const profiles = useQuery({ queryKey: key, enabled: open, retry: false, gcTime: 0, queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = readDownsizeProfiles(await api<unknown>("/representation-profiles", { signal })); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const rows = current() && (!profiles.isError || canRetainCachedQueryData(profiles.error)) ? profiles.data : undefined;
  const profile = rows?.find(row => row.id === profileId);
  const readReady = open && profiles.isSuccess && !profiles.isFetching && !qc.getQueryState(key)?.isInvalidated;
  return <details id="watched-downsize" className="mt-3 rounded-panel border border-rule p-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("downsize.title")}</summary><p className="mt-2 text-meta text-ink-2">{t("downsize.scope")}</p>
    {profiles.isFetching && <p role="status" className="mt-3">{t("common.loading")}</p>}
    {profiles.isError && <QueryErrorState error={null} code="DOWNSIZE-PROFILES" onRetry={() => void profiles.refetch()} />}
    {rows && <FormField htmlFor={`${base}-profile`} label={t("downsize.profile")}><SelectInput id={`${base}-profile`} value={profileId} disabled={blocked || !readReady} onChange={event => setProfileId(event.target.value)}><option value="">{t("downsize.chooseProfile")}</option>{rows.map(row => <option key={row.id} value={row.id}>{row.name} · {t(row.domain === "movie" ? "wanted.domain.movie" : "wanted.domain.series")}</option>)}</SelectInput></FormField>}
    {readReady && rows?.length === 0 && <p className="mt-3 text-ui text-ink-3">{t("downsize.noProfiles")}</p>}
    {profile && <DownsizeProfilePanel key={profile.id} profile={profile} scope={scope} profilesKey={key} parentReadReady={readReady} onBlocked={setBlocked} />}
  </details>;
}
function DownsizeProfilePanel({ profile, scope, profilesKey, parentReadReady, onBlocked }: { profile: DownsizeProfile; scope: readonly [string, boolean]; profilesKey: readonly unknown[]; parentReadReady: boolean; onBlocked: (blocked: boolean) => void }) {
  const qc = useQueryClient(), mode = useObserveMode(), write = useSettingsWrite("watched-downsize"), base = useId();
  const [draft, setDraft] = useState<{ value: DownsizeDraft; revision: string } | null>(null), [after, setAfter] = useState<string | null>(null), [previous, setPrevious] = useState<(string | null)[]>([]), [jobId, setJobId] = useState<string | null>(null), [confirming, setConfirming] = useState(false);
  const request = useRef<ReturnType<typeof downsizePayload>>(null), pendingReview = useRef<{ row: DownsizeProposal; settingsRevision: string } | null>(null), pendingRetire = useRef<{ source: string; revision: string } | null>(null), lock = useRef(false), live = useRef(false);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" && qc.getQueryState(["session"])?.fetchStatus === "idle" && !qc.getQueryState(["session"])?.isInvalidated;
  const fresh = (key: readonly unknown[]) => { const state = qc.getQueryState(key); return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated; };
  const root = `/video/watched-downsize/${encodeURIComponent(profile.id)}`, settingsKey = ["watched-downsize", ...scope, "admin", profile.id];
  const settings = useQuery({ queryKey: settingsKey, enabled: parentReadReady, retry: false, gcTime: 0, queryFn: async ({ signal }) => { if (!current()) throw new Error(); const result = readDownsizeSettings(await api<unknown>(root, { signal }), profile.id); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result; } });
  const saved = current() && (!settings.isError || canRetainCachedQueryData(settings.error)) ? settings.data : undefined;
  const settingsReady = parentReadReady && settings.isSuccess && !settings.isFetching && fresh(settingsKey) && fresh(profilesKey);
  const value = draft?.value ?? saved, payload = value && saved ? downsizePayload(value, saved, profile) : null;
  const proposalKey = ["watched-downsize-proposals", ...scope, "admin", profile.id, saved?.revision, after];
  const proposals = useQuery({ queryKey: proposalKey, enabled: settingsReady && !!saved?.enabled && saved.valid && draft === null, retry: false, gcTime: 0, queryFn: async ({ signal }) => { if (!current() || !saved?.targetSlotKey) throw new Error(); const query = new URLSearchParams({ limit: "25" }); if (after) query.set("after", after); const result = readDownsizeProposals(await api<unknown>(`${root}/proposals?${query}`, { signal }), saved.targetSlotKey); signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result; } });
  const page = settingsReady && draft === null && proposals.isSuccess && !proposals.isFetching ? proposals.data : null;
  const lastJob = useQuery<{ status: string }>({ queryKey: ["job-feedback", jobId], enabled: false });
  const jobBusy = jobId !== null && (!lastJob.isSuccess || lastJob.isFetching || !["succeeded", "failed", "cancelled"].includes(lastJob.data.status));
  const preview = useMutation({ mutationFn: async () => { const input = pendingReview.current; pendingReview.current = null; if (!input || !current() || !fresh(settingsKey) || !fresh(profilesKey) || !fresh(proposalKey) || qc.getQueryData<DownsizeSettings>(settingsKey)?.revision !== input.settingsRevision) throw new Error(); const result = readDownsizePreview(await api<unknown>(`${root}/${encodeURIComponent(input.row.sourceRepresentationId)}/preview`, { method: "POST", body: "{}" }), profile.id, input.row); if (!current() || !fresh(settingsKey) || qc.getQueryData<DownsizeSettings>(settingsKey)?.revision !== input.settingsRevision || !result) throw new Error(); return { view: result, settingsRevision: input.settingsRevision }; }, onSettled: () => { lock.current = false; } });
  const review = settingsReady && page && draft === null && preview.isSuccess && preview.data.settingsRevision === saved?.revision && page.proposals.some(row => row.sourceRepresentationId === preview.data.view.sourceRepresentationId && row.sourceFileAssetId === preview.data.view.sourceFileAssetId && row.resourceRef === preview.data.view.resourceRef && row.targetSlotKey === preview.data.view.targetSlotKey) ? preview.data.view : null;
  const save = useMutation({ mutationFn: async () => { const input = request.current; request.current = null; if (!input || !current() || !liveSave.current || !fresh(settingsKey) || !fresh(profilesKey)) throw new Error(); return write.request(root, { method: "PUT", body: JSON.stringify(input) }, (result): result is DownsizeSettings => { const parsed = readDownsizeSettings(result, profile.id); return !!parsed && parsed.enabled === input.enabled && parsed.sourceSlotKey === input.sourceSlotKey && parsed.targetSlotKey === input.targetSlotKey; }); }, onSuccess: () => { setDraft(null); setAfter(null); setPrevious([]); preview.reset(); void settings.refetch(); void qc.invalidateQueries({ queryKey: ["watched-downsize-proposals"] }); }, onError: () => { void settings.refetch(); }, onSettled: () => { lock.current = false; } });
  const retire = useMutation({ mutationFn: async () => { const input = pendingRetire.current; pendingRetire.current = null; if (!input || !current() || !live.current || !fresh(settingsKey) || !fresh(profilesKey) || !fresh(proposalKey)) throw new Error(); return write.request(`${root}/${encodeURIComponent(input.source)}/retire`, { method: "POST", body: JSON.stringify({ expectedRevision: input.revision }) }, isDownsizeRetirement); }, onSuccess: result => { preview.reset(); if (result.status === "queued" && result.jobId) setJobId(result.jobId); void qc.invalidateQueries({ queryKey: ["watched-downsize-proposals"] }); }, onError: () => { preview.reset(); }, onSettled: () => { lock.current = false; } });
  const busy = save.isPending || preview.isPending || retire.isPending || write.pending || write.uncertain || confirming || jobBusy;
  live.current = mode.mutationsAllowed && write.readReady && parentReadReady && draft === null;
  // Configuration drafts authorize only their own guarded save; retirement always requires no draft.
  const saveAllowed = mode.mutationsAllowed && write.readReady && settingsReady && !busy && !!payload && !!draft && draft.revision === saved?.revision;
  const liveSave = useRef(false); liveSave.current = mode.mutationsAllowed && write.readReady && parentReadReady;
  useEffect(() => { onBlocked(busy || draft !== null); }, [busy, draft, onBlocked]);
  useEffect(() => () => onBlocked(false), [onBlocked]);
  function change(patch: Partial<DownsizeDraft>) { if (!saved || !value || busy || !settingsReady) return; setDraft({ value: { enabled: value.enabled, sourceSlotKey: value.sourceSlotKey, targetSlotKey: value.targetSlotKey, ...patch }, revision: draft?.revision ?? saved.revision }); preview.reset(); save.reset(); retire.reset(); }
  function reviewSource(row: DownsizeProposal) { if (busy || lock.current || !saved || !settingsReady || !page || draft !== null) return; lock.current = true; pendingReview.current = { row, settingsRevision: saved.revision }; preview.reset(); retire.reset(); preview.mutate(); }
  function changePage(next: string | null, back = false) { if (busy || lock.current) return; preview.reset(); retire.reset(); if (back) setPrevious(previous.slice(0, -1)); else setPrevious([...previous, after].slice(-20)); setAfter(next); }
  async function retireSource() { if (!review || review.state !== "ready-to-review-retirement" || busy || lock.current || !live.current || !settingsReady || !page) return; const input = { source: review.sourceRepresentationId, revision: review.revision }; lock.current = true; setConfirming(true); let issued = false;
    try { if (!await confirmAction(t("downsize.confirm"), { confirmLabel: t("downsize.retire") })) return; if (!current() || !live.current || !fresh(settingsKey) || !fresh(profilesKey) || !fresh(proposalKey)) return; pendingRetire.current = input; issued = true; retire.mutate(); } finally { if (!issued) lock.current = false; setConfirming(false); }
  }
  return <div className="mt-3 space-y-3">
    {settings.isFetching && <p role="status">{t("common.loading")}</p>}{settings.isError && <QueryErrorState error={null} code="DOWNSIZE-SETTINGS" onRetry={() => void settings.refetch()} />}
    {saved && <><p className="text-meta text-ink-2">{t("downsize.saved", { enabled: t(saved.enabled ? "downsize.on" : "downsize.off"), source: saved.sourceSlotKey ?? t("downsize.unselected"), target: saved.targetSlotKey ?? t("downsize.unselected") })}</p>{!saved.valid && <p role="status" className="text-warning">{t("downsize.ruleNeedsReview")}</p>}
      <fieldset disabled={busy || !settingsReady} className="grid gap-3 sm:grid-cols-2"><legend className="sr-only">{t("downsize.rule")}</legend><div className="sm:col-span-2"><Toggle id={`${base}-enabled`} label={t("downsize.enable")} checked={value?.enabled ?? false} onChange={enabled => change({ enabled })} /></div><FormField htmlFor={`${base}-source`} label={t("downsize.sourceSlot")}><SelectInput id={`${base}-source`} value={value?.sourceSlotKey ?? ""} onChange={event => change({ sourceSlotKey: event.target.value || null })}><option value="">{t("downsize.unselected")}</option>{profile.slots.map(slot => <option key={slot.key} value={slot.key}>{slot.label} · {slot.key}</option>)}</SelectInput></FormField><FormField htmlFor={`${base}-target`} label={t("downsize.targetSlot")}><SelectInput id={`${base}-target`} value={value?.targetSlotKey ?? ""} onChange={event => change({ targetSlotKey: event.target.value || null })}><option value="">{t("downsize.unselected")}</option>{profile.slots.map(slot => <option key={slot.key} value={slot.key}>{slot.label} · {slot.key}</option>)}</SelectInput></FormField></fieldset>
      <p className="text-meta text-ink-3">{t("downsize.ruleRequirements")}</p>
      <DirtyFormActions dirty={draft !== null} busy={busy} revision={JSON.stringify(draft)} label={t("downsize.title")} onCancel={() => { setDraft(null); save.reset(); preview.reset(); }} className="flex flex-wrap gap-3"><Button disabled={!saveAllowed} onClick={() => { if (!saveAllowed || !payload || !draft || lock.current || !liveSave.current) return; request.current = { ...payload, expectedRevision: draft.revision }; lock.current = true; save.mutate(); }}>{t(save.isPending ? "settings.form.saving" : "common.save")}</Button><Button variant="ghost" disabled={busy} onClick={() => { preview.reset(); void settings.refetch(); }}>{t("downsize.reloadRule")}</Button></DirtyFormActions>
      {draft && draft.revision !== saved.revision && <div className="text-meta text-warning"><p>{t("downsize.draftConflict")}</p><Button variant="ghost" disabled={busy || !settingsReady} onClick={() => { setDraft({ ...draft, revision: saved.revision }); save.reset(); }}>{t("downsize.acceptBaseline")}</Button></div>}
    </>}
    {save.isError && <p role="alert" className="text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : "downsize.saveFailed")}</p>}
    {proposals.isFetching && <p role="status">{t("common.loading")}</p>}{proposals.isError && <QueryErrorState error={null} code="DOWNSIZE-PROPOSALS" onRetry={() => { preview.reset(); void proposals.refetch(); }} />}
    {page && <><p className="text-meta text-ink-3">{t("downsize.pageScope", { scanned: formatNumber(page.scanned), count: formatNumber(page.proposals.length) })}</p>{page.proposals.length === 0 && <p className="text-ui text-ink-3">{t(page.complete ? "downsize.empty" : "downsize.emptyPage")}</p>}<ul className="divide-y divide-rule">{page.proposals.map(row => <li key={row.sourceRepresentationId} className="flex flex-wrap items-center justify-between gap-3 py-3"><span className="min-w-0 text-ui [overflow-wrap:anywhere]">{row.title}</span><Button variant="secondary" disabled={busy} onClick={() => reviewSource(row)}>{t("downsize.reviewFiles")}</Button></li>)}</ul><div className="flex flex-wrap gap-3"><Button variant="ghost" disabled={busy || previous.length === 0} onClick={() => changePage(previous.at(-1) ?? null, true)}>{t("common.previous")}</Button><Button variant="ghost" disabled={busy || !page.nextCursor} onClick={() => changePage(page.nextCursor)}>{t("common.next")}</Button><Button variant="ghost" disabled={busy} onClick={() => { setAfter(null); setPrevious([]); preview.reset(); if (after === null) void proposals.refetch(); }}>{t("downsize.restart")}</Button></div></>}
    {preview.isError && <QueryErrorState error={null} code="DOWNSIZE-FILE-REVIEW" />}
    {review && <><DownsizeFileReview view={review} />{review.state === "needs-target" ? <Link className="inline-flex min-h-11 items-center text-ui text-accent underline" to="/explorer" search={() => ({ resourceRef: review.search.resourceRef, title: review.title, representationTag: review.search.representationTag })}>{t("downsize.findTarget")}</Link> : <Button disabled={busy || !live.current || !settingsReady} onClick={() => void retireSource()}>{t("downsize.retire")}</Button>}</>}
    {!mode.mutationsAllowed && <p className="text-meta text-warning">{t("downsize.modeBlocked")}</p>}
    {retire.isError && <p role="alert" className="text-danger">{t(write.uncertain ? "settingsPanels.uncertain" : retire.error instanceof ApiRequestError && retire.error.status === 409 ? "downsize.reviewChanged" : "downsize.retireFailed")}</p>}
    {retire.isSuccess && <p role="status" className="text-ui">{t(retire.data.status === "queued" ? "downsize.queued" : retire.data.status === "plan_only" ? "downsize.planOnly" : "downsize.reviewRequired")}</p>}
    {jobId && <JobFeedback jobId={jobId} label={t("downsize.job")} refreshKey="watched-downsize-proposals" secondRefreshKey="representation-retention-forecast" />}
  </div>;
}
