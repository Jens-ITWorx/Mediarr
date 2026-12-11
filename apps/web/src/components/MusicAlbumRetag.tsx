import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { musicRetagFields, type MusicTaggingProfile } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  musicRetagApplyBodies,
  musicRetagFieldLabels,
  musicRetagPreviewPath,
  musicRetagProvenanceLabel,
  parseMusicRetagPreview,
  parseMusicRetagResult,
  parseMusicTaggingProfile,
  toggleMusicRetagField,
  isMusicRetagResultForRequest,
} from "../lib/music-retag.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button, QueryErrorState, SelectInput, StateChip } from "./ui/index.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { confirmAction } from "./ConfirmHost.js";
import { isReadAccessRefusal } from "../lib/cached-read.js";
import { t } from "../i18n/messages.js";

/**
 * Album retag (ledger 277): the tagging profile, a read-only per-file preview with provenance, and a
 * reviewed apply that queues the existing tagged-copy for ready files only (original retained).
 */
type Props = { albumId: string; albumTitle: string; onClose: () => void };
export function MusicAlbumRetag(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (!scope || !role) return <WorkspaceDialog open title={t("musicAlbumRetag.retagAlbumFiles")} onClose={props.onClose}>{session.isPending ? <p role="status">{t("common.loading")}</p> : <QueryErrorState error={session.isError ? session.error : null} code="MUSIC-RETAG-SESSION" onRetry={() => void session.refetch()} />}</WorkspaceDialog>;
  return <ScopedRetag key={JSON.stringify([props.albumId, ...scope, role])} {...props} scope={scope} role={role} />;
}
function ScopedRetag({
  albumId,
  albumTitle,
  onClose,
  scope,
  role,
}: Props & { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient();
  const session = useSession();
  const admin = session.isSuccess && session.fetchStatus === "idle" && session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: role === "admin" }), mode = useRuntimeMode({ enabled: role === "admin" }), write = useSettingsWrite(`music-album-retag:${albumId}`);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState<MusicTaggingProfile | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const alive = useRef(true), permission = useRef({ profile: false, copy: false });
  const [error, setError] = useState<unknown>(null);
  const [outcomes, setOutcomes] = useState<ReturnType<typeof parseMusicRetagResult>["results"]>([]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const currentScope = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const profileKey = ["music-tagging-profile", ...scope, role], previewKey = ["music-retag", albumId, ...scope, role];
  const profile = useQuery({
    queryKey: profileKey,
    queryFn: async ({ signal }) => {
      if (!currentScope()) throw new Error(); const value = parseMusicTaggingProfile(await api<unknown>("/music/tagging-profile", { signal })); signal.throwIfAborted(); if (!currentScope()) throw new Error(); return value;
    },
    retry: false,
  });
  const preview = useQuery({
    queryKey: previewKey,
    queryFn: async ({ signal }) => {
      if (!currentScope()) throw new Error(); const value = parseMusicRetagPreview(await api<unknown>(musicRetagPreviewPath(albumId), { signal })); signal.throwIfAborted(); if (!currentScope() || value.albumId !== albumId) throw new Error(); return value;
    },
    retry: false,
    refetchOnWindowFocus: false,
  });
  const accessRefused = isReadAccessRefusal(profile.error) || isReadAccessRefusal(preview.error);
  const profileView = !accessRefused && profile.isSuccess && profile.fetchStatus === "idle" ? profile.data : null;
  const previewView = !accessRefused && preview.isSuccess && preview.fetchStatus === "idle" && preview.data.albumId === albumId ? preview.data : null;
  const profileAllowed = admin && observe.mutationsAllowed && write.readReady && !!profileView && !write.uncertain;
  const copyAllowed = profileAllowed && mode.normal && !!previewView && previewView.profileRevision === profileView?.revision && draft === null;
  permission.current = { profile: profileAllowed, copy: copyAllowed };
  const writableNow = (kind: "profile" | "copy") => currentScope() && permission.current[kind] &&
    qc.getQueryState(profileKey)?.status === "success" && qc.getQueryState(profileKey)?.fetchStatus === "idle" && !qc.getQueryState(profileKey)?.isInvalidated &&
    (kind === "profile" || qc.getQueryState(previewKey)?.status === "success" && qc.getQueryState(previewKey)?.fetchStatus === "idle" && !qc.getQueryState(previewKey)?.isInvalidated);
  async function run(work: () => Promise<string>) {
    if (busyRef.current || !writableNow("profile")) return;
    busyRef.current = true;
    setBusy(true);
    setError(null); setMessage(null); setOutcomes([]);
    try {
      const result = await work(); if (currentScope()) setMessage(result);
    } catch (failure) {
      if (currentScope()) setError(failure);
    } finally {
      await qc.invalidateQueries({ queryKey: ["music-retag", albumId] });
      busyRef.current = false;
      if (currentScope()) { setBusy(false); setSelected(new Set()); }
    }
  }
  const current = draft ?? profileView?.profile ?? null;
  const ready = previewView?.tracks.filter((track) => track.status === "ready") ?? [];
  const processing = busy || write.pending || write.uncertain;
  return (
    <WorkspaceDialog
      open
      title={t("musicAlbumRetag.retagAlbumFiles")}
      description={t("musicAlbumRetag.writesACorrectedCopyPer")}
      width="4xl"
      closeDisabled={processing}
      onClose={() => {
        if (busyRef.current || processing) return;
        if (draft !== null) void confirmAction(t("settings.form.discardConfirm"), { confirmLabel: t("ux.confirm.discard") }).then(confirmed => { if (confirmed && currentScope() && !busyRef.current) onClose(); });
        else onClose();
      }}
    >
      {previewView && <p className="mb-3 break-words text-sm font-medium">{albumTitle}</p>}
      {current && profileView && (
        <section aria-label={t("musicAlbumRetag.taggingProfile")} className="mb-4 rounded-control border border-rule p-3">
          <h3 className="mb-2 text-sm font-semibold">{t("musicAlbumRetag.taggingProfile")}</h3>
          <p className="mb-2 text-meta text-ink-3">{t("musicTagComparison.profileScope")}</p>
          <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm" disabled={!profileAllowed || processing}>
            <legend className="sr-only">{t("musicAlbumRetag.managedTags")}</legend>
            {musicRetagFields.map((field) => (
              <label key={field} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={current.fields.includes(field)}
                  onChange={() => setDraft(toggleMusicRetagField(current, field))}
                />
                {musicRetagFieldLabels[field]}
                {!profileView.writerFields.mp3.includes(field) && (
                  <span className="text-xs text-ink-3">{t("musicAlbumRetag.flacOnly")}</span>
                )}
              </label>
            ))}
          </fieldset>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <label className="flex items-center gap-2">
              <span>{t("musicAlbumRetag.policy")}</span>
              <SelectInput
                value={current.policy}
                disabled={!profileAllowed || processing}
                onChange={(event) =>
                  setDraft({
                    ...current,
                    policy: event.target.value === "fill-missing" ? "fill-missing" : "overwrite-managed",
                  })
                }
              >
                <option value="overwrite-managed">{t("musicAlbumRetag.overwriteManagedTags")}</option>
                <option value="fill-missing">{t("musicAlbumRetag.onlyFillMissingTags")}</option>
              </SelectInput>
            </label>
            <span className="text-xs text-ink-3">{t("musicAlbumRetag.artworkAndReplaygainAreAlways")}</span>
          </div>
        </section>
      )}
      {draft !== null && <DirtyFormActions dirty revision={JSON.stringify(draft)} busy={processing} label={t("musicAlbumRetag.taggingProfile")} onCancel={() => setDraft(null)} className="mb-3 flex flex-wrap gap-2"><Button variant="secondary" disabled={!profileAllowed || processing} onClick={() => void run(async () => {
        const desired = draft;
        if (!desired || !profileView || !writableNow("profile")) throw new Error();
        await write.request("/music/tagging-profile", { method: "PUT", body: JSON.stringify({ expectedRevision: profileView.revision, profile: desired }) }, (value): value is ReturnType<typeof parseMusicTaggingProfile> => { try { const saved = parseMusicTaggingProfile(value).profile; return saved.policy === desired.policy && saved.fields.length === desired.fields.length && desired.fields.every(field => saved.fields.includes(field)); } catch { return false; } });
        if (currentScope()) setDraft(null);
        await qc.invalidateQueries({ queryKey: ["music-tagging-profile"] });
        await qc.invalidateQueries({ queryKey: ["music-tag-comparisons", albumId] });
        return t("musicAlbumRetag.profileSavedAnalyzeFilesAgain");
      })}>{t(busy ? "musicTagComparison.savingProfile" : "musicAlbumRetag.saveProfile")}</Button></DirtyFormActions>}
      {profile.isError && <QueryErrorState error={profile.error} code="MUSIC-TAGGING-PROFILE" onRetry={() => void profile.refetch()} />}
      {preview.isPending && <p role="status" className="text-sm">{t("musicAlbumRetag.loadingRetagPreview")}</p>}
      {preview.isError && (
        <QueryErrorState error={preview.error} code="MUSIC-RETAG-PREVIEW" onRetry={() => void preview.refetch()} />
      )}
      {error !== null && <QueryErrorState error={error} code="MUSIC-RETAG-WRITE" onRetry={() => { setError(null); void profile.refetch(); void preview.refetch(); }} />}
      {write.uncertain && <p role="alert" className="mb-2 text-meta text-warning">{t("settingsPanels.uncertain")}</p>}
      {admin && (!observe.mutationsAllowed || !mode.normal) && <p className="mb-2 text-meta text-warning">{t("musicTagComparison.modeBlocked")}</p>}
      {message && (
        <p role="status" className="mb-2 text-sm">
          {message}
        </p>
      )}
      {!message && outcomes.length > 0 && <p role="status" className="mb-2 text-meta">{t("musicTagComparison.result", { queued: outcomes.filter(item => item.status === "queued").length, reused: outcomes.filter(item => item.status === "reused").length, refused: outcomes.filter(item => item.status === "refused").length })}</p>}
      {outcomes.some(item => item.reason) && <details className="mb-3 text-meta text-ink-3"><summary className="min-h-11 cursor-pointer md:min-h-8">{t("pageCrash.details")}</summary><ul className="list-inside list-disc break-words">{outcomes.filter(item => item.reason).map(item => <li key={item.fileId}>{item.reason}</li>)}</ul></details>}
      {previewView && (
        <>
          {previewView.truncated && (
            <p className="mb-2 text-xs text-ink-3">{t("musicAlbumRetag.onlyTheFirst500Files")}</p>
          )}
          <ul className="space-y-3" aria-label={t("musicAlbumRetag.filesToRetag")}>
            {previewView.tracks.map((track) => (
              <li key={track.fileId} className="rounded-control border border-rule p-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  {track.status === "ready" && admin && (
                    <input
                      type="checkbox"
                      aria-label={t("musicAlbumRetag.select", { fileName: track.fileName })}
                      checked={selected.has(track.fileId)}
                      disabled={!copyAllowed || processing}
                      onChange={() => {
                        const next = new Set(selected);
                        if (next.has(track.fileId)) next.delete(track.fileId);
                        else next.add(track.fileId);
                        setSelected(next);
                      }}
                    />
                  )}
                  <span className="text-xs">
                    {track.discNumber}-{track.trackNumber}
                  </span>
                  <span className="break-all">{track.fileName}</span>
                  <StateChip tone={track.status === "ready" ? "info" : track.status === "current" ? "success" : "warning"}>
                    {track.status === "ready" ? t("musicAlbumRetag.ready") : track.status === "current" ? t("musicAlbumRetag.matchesProfile") : t("musicAlbumRetag.held")}
                  </StateChip>
                </div>
                {track.reason && <p className="mt-1 text-xs text-ink-2">{track.reason}</p>}
                {track.operation && (
                  <p className="mt-1 text-xs text-ink-2">{t("musicAlbumRetag.taggedCopyOperationRecoverOr", { phase: track.operation.phase })}</p>
                )}
                {track.fields.some((field) => field.managed) && (
                  <table className="mt-2 w-full text-left text-xs">
                    <thead>
                      <tr className="text-ink-3">
                        <th className="pr-2">{t("musicAlbumRetag.tag")}</th>
                        <th className="pr-2">{t("musicAlbumRetag.current")}</th>
                        <th className="pr-2">{t("musicAlbumRetag.proposed")}</th>
                        <th className="pr-2">{t("musicAlbumRetag.source")}</th>
                        <th>{t("musicAlbumRetag.decision")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {track.fields
                        .filter((field) => field.managed)
                        .map((field) => (
                          <tr key={field.field} className={field.action === "write" ? "font-semibold" : ""}>
                            <td className="pr-2">{musicRetagFieldLabels[field.field]}</td>
                            <td className="break-all pr-2">{field.current ?? "—"}</td>
                            <td className="break-all pr-2">{field.proposed ?? "—"}</td>
                            <td className="break-all pr-2">{musicRetagProvenanceLabel(field.provenance)}</td>
                            <td>{field.action === "write" ? t("musicAlbumRetag.write") : (field.reason ?? field.action)}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                )}
              </li>
            ))}
          </ul>
          {admin && ready.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                disabled={!copyAllowed || processing}
                onClick={() => setSelected(new Set(ready.map((track) => track.fileId)))}
              >{t("musicAlbumRetag.selectAllReady")}</Button>
              <Button
                variant="primary"
                disabled={!copyAllowed || processing || !selected.size}
                onClick={() =>
                  void run(async () => {
                    if (!previewView || !writableNow("copy")) throw new Error();
                    const bodies = musicRetagApplyBodies(previewView, selected);
                    if (!bodies.length) return t("musicAlbumRetag.selectAtLeastOneReady");
                    const results = [];
                    for (const body of bodies) {
                      if (!writableNow("copy")) throw new Error();
                      results.push(
                        ...parseMusicRetagResult(
                          await write.request(musicRetagPreviewPath(albumId), {
                            method: "POST",
                            body: JSON.stringify(body),
                          }, (value): value is ReturnType<typeof parseMusicRetagResult> => isMusicRetagResultForRequest(value, albumId, body))
                        ).results
                      );
                      if (currentScope()) setOutcomes([...results]);
                    }
                    return t("musicTagComparison.result", { queued: results.filter(item => item.status === "queued").length, reused: results.filter(item => item.status === "reused").length, refused: results.filter(item => item.status === "refused").length });
                  })
                }
              >{busy ? t("musicTagComparison.queueing") : t("musicAlbumRetag.retagSelected", { size: selected.size || "" })}</Button>
            </div>
          )}
        </>
      )}
    </WorkspaceDialog>
  );
}
