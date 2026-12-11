import { useEffect, useId, useRef, useState } from "react";
import { audioCodecQualityTier } from "@mediarr/contracts";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import {
  currentMusicQualityChange,
  musicPolicySourceLabel,
  musicQualityChange,
  musicQualityFailure,
  musicQualityTargetPath,
  parseMusicScopedQualityAcknowledgement,
  parseMusicQualityView,
  type MusicQualityOverrides,
  type MusicQualityView,
  type MusicQualityTarget,
} from "../lib/music-quality-policy.js";
import { UiIcon } from "./UiIcon.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, SelectInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

export function EditMusicQualityPolicy({
  albumId,
  albumTitle,
  disabled = false,
}: {
  albumId: string;
  albumTitle: string;
  disabled?: boolean;
}) {
  return (
    <MusicQualityEditor
      target={{ kind: "album", id: albumId }}
      title={albumTitle}
      disabled={disabled}
    />
  );
}

export function EditMusicArtistQualityPolicy({
  artistId,
  artistName,
  disabled = false,
}: {
  artistId: string;
  artistName: string;
  disabled?: boolean;
}) {
  return (
    <MusicQualityEditor
      target={{ kind: "artist", id: artistId }}
      title={artistName}
      disabled={disabled}
    />
  );
}

function MusicQualityEditor({
  target,
  title,
  disabled,
}: {
  target: MusicQualityTarget;
  title: string;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const scopeKey = target.kind === "album" ? target.id : `artist:${target.id}`;
  const writes = useIsMutating({ mutationKey: ["music-quality-policy-save", scopeKey] });
  return (
    <>
      <Button
        variant="ghost"
        aria-label={
          target.kind === "artist" ? t("editMusicQualityPolicy.qualityDefaultsFor", { title }) : t("editMusicQualityPolicy.qualityPolicyFor", { title })
        }
        title={target.kind === "artist" ? t("editMusicQualityPolicy.artistQualityDefaults") : t("editMusicQualityPolicy.qualityPolicy")}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={writes > 0}
        onClick={() => setOpen(true)}
      >
        <UiIcon name="settings" />
      </Button>
      {open && (
        <QualityDialog
          key={scopeKey}
          target={target}
          title={title}
          disabled={disabled}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function QualityDialog({
  target,
  title,
  disabled,
  onClose,
}: {
  target: MusicQualityTarget;
  title: string;
  disabled: boolean;
  onClose: () => void;
}) {
  const artistMode = target.kind === "artist";
  const scopeKey = artistMode ? `artist:${target.id}` : target.id;
  const path = musicQualityTargetPath(target);
  const session = useSession();
  const inputId = useId();
  const qc = useQueryClient();
  const alive = useRef(false);
  const generation = useRef(0);
  const submitLocked = useRef(false);
  const [draft, setDraft] = useState<MusicQualityOverrides | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [refreshBlocked, setRefreshBlocked] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const list = useQuery({
    queryKey: ["music-quality-policy", scopeKey],
    queryFn: async ({ signal }) =>
      parseMusicQualityView(await api<unknown>(path, { signal }), target),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const latest = useRef({
    actorId: session.data?.user.id,
    role: session.data?.user.role,
    disabled,
  });
  latest.current = { actorId: session.data?.user.id, role: session.data?.user.role, disabled };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
    };
  }, [scopeKey]);
  useEffect(() => {
    generation.current++;
    setDraft(list.data?.overrides ?? null);
  }, [session.data?.user.id, session.data?.user.role, disabled]);
  useEffect(() => {
    setDraft(list.data?.overrides ?? null);
  }, [list.data, list.dataUpdatedAt]);
  useEffect(() => {
    setConfirmed(false);
  }, [draft, list.dataUpdatedAt, session.data?.user.id, session.data?.user.role, disabled]);

  async function refreshRelated() {
    const results = await Promise.allSettled(
      [
        "artist",
        "music",
        "wanted",
        "policy-for",
        "media-history",
        "activity",
        "activity-detail",
        ...(artistMode ? ["music-quality-policy"] : []),
      ].map((key) => qc.invalidateQueries({ queryKey: [key] }, { throwOnError: true }))
    );
    await qc.invalidateQueries({
      queryKey: ["music-quality-policy", scopeKey],
      refetchType: "none",
    });
    const fresh = await list.refetch();
    return (
      results.every((result) => result.status === "fulfilled") && fresh.isSuccess && !fresh.isError
    );
  }

  const save = useMutation({
    mutationKey: ["music-quality-policy-save", scopeKey],
    retry: false,
    mutationFn: async ({
      base,
      desired,
      actorId,
    }: {
      base: MusicQualityView;
      desired: MusicQualityOverrides;
      actorId: string;
    }) => {
      const started = generation.current;
      let acknowledged = false;
      let sent = false;
      let responseReceived = false;
      let message = "";
      try {
        const freshSession = await session.refetch();
        if (
          !freshSession.isSuccess ||
          freshSession.isError ||
          freshSession.data?.user.id !== actorId ||
          freshSession.data.user.role !== "admin"
        )
          throw new Error(t("editMusicQualityPolicy.sessionChanged"));
        const fresh = await list.refetch();
        if (
          !alive.current ||
          generation.current !== started ||
          latest.current.disabled ||
          latest.current.actorId !== actorId ||
          latest.current.role !== "admin" ||
          !fresh.isSuccess ||
          fresh.isError ||
          !fresh.data
        )
          throw new Error(t("editMusicQualityPolicy.evidenceChanged"));
        const change = currentMusicQualityChange(base, fresh.data, desired);
        sent = true;
        const raw = await api<unknown>(path, {
          method: "PUT",
          body: JSON.stringify(change),
        });
        responseReceived = true;
        parseMusicScopedQualityAcknowledgement(raw, base, change);
        acknowledged = true;
        message = artistMode ? t("residual.artist_quality_defaults_saved_4517a7") : t("residual.quality_policy_saved_304fc4");
      } catch (error) {
        message = responseReceived
          ? t("residual.the_save_acknowledgement_could_not_be_verified_revie_c9b00e")
          : error instanceof ApiRequestError
            ? musicQualityFailure(error.status)
            : sent
              ? musicQualityFailure()
              : t("residual.policy_evidence_or_access_changed_review_the_refresh_6a2629");
      }
      const refreshed = await refreshRelated().catch(() => false);
      if (!alive.current || generation.current !== started) return;
      setRefreshBlocked(!refreshed);
      setNotice({
        error: !acknowledged || !refreshed,
        text: refreshed
          ? message
          : t("editMusicQualityPolicy.currentValuesCouldNotBe", { message }),
      });
    },
    onSettled: () => {
      submitLocked.current = false;
    },
  });
  const allowed =
    !disabled &&
    !refreshBlocked &&
    session.isSuccess &&
    !session.isError &&
    session.data?.user.role === "admin" &&
    list.isSuccess &&
    !list.isError &&
    list.data.status === "ready" &&
    list.data.access.canEdit;
  const busy = save.isPending || reloading;
  const unavailable = !allowed || busy || list.isFetching;
  const change = list.data && draft ? musicQualityChange(list.data, draft) : null;
  const targetConflict =
    draft?.renditionTarget?.tier === "lossy" &&
    (draft.minFormatTier === "lossless" ||
      (draft.minFormatTier === null &&
        list.data?.overrides.minFormatTier === null &&
        list.data.effective?.minFormatTier === "lossless"));
  const submit = () => {
    if (
      submitLocked.current ||
      unavailable ||
      targetConflict ||
      (artistMode && !confirmed) ||
      !change ||
      !list.data ||
      !draft ||
      !session.data
    )
      return;
    submitLocked.current = true;
    setConfirmed(false);
    setNotice(null);
    save.mutate({ base: list.data, desired: draft, actorId: session.data.user.id });
  };
  async function reload() {
    if (submitLocked.current || busy) return;
    submitLocked.current = true;
    setConfirmed(false);
    setReloading(true);
    setDraft(null);
    setNotice(null);
    try {
      const freshSession = await session.refetch();
      const fresh = await list.refetch();
      if (!alive.current) return;
      const failed =
        !freshSession.isSuccess || freshSession.isError || !fresh.isSuccess || fresh.isError;
      setRefreshBlocked(failed);
      if (!failed) setDraft(fresh.data.overrides);
      if (failed)
        setNotice({ error: true, text: t("editMusicQualityPolicy.currentPolicyOrSessionCould") });
    } finally {
      submitLocked.current = false;
      if (alive.current) setReloading(false);
    }
  }
  const view = list.data;
  const reason =
    view?.access.reason ??
    (session.data?.user.role !== "admin"
      ? t("editMusicQualityPolicy.administratorAccessIsRequired")
      : disabled
        ? t("editMusicQualityPolicy.editingIsCurrentlyUnavailable")
        : null);
  const actionsDirty = !!draft && !!view && JSON.stringify(draft) !== JSON.stringify(view.overrides);
  const footerActions = (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={busy} label={artistMode ? t("editMusicQualityPolicy.artistQualityDefaults") : t("editMusicQualityPolicy.musicQualityPolicy")} className="flex flex-wrap items-center justify-between gap-2">
        <Button
          variant="ghost"
          title={t("editMusicQualityPolicy.reloadQualityPolicy")}
          aria-label={t("editMusicQualityPolicy.reloadQualityPolicy")}
          disabled={busy || list.isFetching}
          onClick={() => void reload()}
        >
          <UiIcon name="refresh" />
        </Button>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={
              unavailable ||
              !draft ||
              (draft.requireComplete === null &&
                draft.minFormatTier === null &&
                !draft.renditionTarget)
            }
            onClick={() => {
              setConfirmed(false);
              setDraft({ requireComplete: null, minFormatTier: null, renditionTarget: null });
              setNotice(null);
            }}
          >{t("editMusicQualityPolicy.resetOverrides")}</Button>
          <Button
            className="inline-flex items-center gap-2"
            disabled={unavailable || targetConflict || !change || (artistMode && !confirmed)}
            onClick={submit}
          >
            <UiIcon name="save" />
            {save.isPending ? t("editMusicQualityPolicy.saving") : artistMode ? t("editMusicQualityPolicy.saveDefaults") : t("editMusicQualityPolicy.savePolicy")}
          </Button>
        </div>

      <Button variant="ghost" disabled={busy} onClick={() => { if (!submitLocked.current && !busy) onClose(); }}>{t("workspaceDialog.close")}</Button>
    </DirtyFormActions>
  );
  return (
    <WorkspaceDialog
      footer={footerActions} footerActive={actionsDirty}
      open
      onClose={() => {
        if (!submitLocked.current && !busy) onClose();
      }}
      title={artistMode ? t("editMusicQualityPolicy.artistQualityDefaults") : t("editMusicQualityPolicy.musicQualityPolicy")}
      width="lg"
    >
      <p className="mb-4 break-words text-left text-sm font-medium text-ink">{title}</p>
      {list.isPending && (
        <p role="status" className="text-sm text-ink-2">{t("editMusicQualityPolicy.loadingQualityPolicy")}</p>
      )}
      {list.isError && (
        <p role="alert" className="text-sm text-danger">{t("editMusicQualityPolicy.qualityPolicyCouldNotBe")}</p>
      )}
      {view && !list.isError && (
        <>
          {view.status === "blocked" && (
            <p role="status" className="text-sm text-ink-2">{t("editMusicQualityPolicy.qualityPolicyUnavailable")}</p>
          )}
          {reason && <p className="mb-4 break-words text-sm text-ink-2">{reason}</p>}
          {view.effective && view.provenance && (
            <dl className="mb-5 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-3 border-b border-rule pb-4 text-left text-sm">
              <dt className="text-ink-2">
                {artistMode ? t("editMusicQualityPolicy.defaultCompleteness") : t("editMusicQualityPolicy.effectiveCompleteness")}
              </dt>
              <dd>
                {view.effective.requireComplete
                  ? t("editMusicQualityPolicy.completeAlbumRequired")
                  : t("editMusicQualityPolicy.partialAlbumAllowed")}
                <span className="block text-xs text-ink-3">
                  {musicPolicySourceLabel(
                    view.provenance.requireComplete.scopeType,
                    view.provenance.requireComplete.scopeId
                  )}
                </span>
              </dd>
              <dt className="text-ink-2">
                {artistMode ? t("editMusicQualityPolicy.defaultMinimumFormat") : t("editMusicQualityPolicy.effectiveMinimumFormat")}
              </dt>
              <dd>
                {view.effective.minFormatTier === "lossless" ? t("editMusicQualityPolicy.losslessOnly") : t("editMusicQualityPolicy.lossyAllowed")}
                <span className="block text-xs text-ink-3">
                  {musicPolicySourceLabel(
                    view.provenance.minFormatTier.scopeType,
                    view.provenance.minFormatTier.scopeId
                  )}
                </span>
              </dd>
              <dt className="text-ink-2">{t("editMusicQualityPolicy.effectiveAudioTarget")}</dt>
              <dd>
                {view.effective.renditionTarget
                  ? t("editMusicQualityPolicy.only", { toUpperCase: view.effective.renditionTarget.codec?.toUpperCase() ?? view.effective.renditionTarget.tier })
                  : t("editMusicQualityPolicy.noExactTarget")}
                {view.provenance.renditionTarget && (
                  <span className="block text-xs text-ink-3">
                    {musicPolicySourceLabel(
                      view.provenance.renditionTarget.scopeType,
                      view.provenance.renditionTarget.scopeId
                    )}
                  </span>
                )}
              </dd>
            </dl>
          )}
          {draft && (
            <div className="space-y-4 text-left">
              <div className="text-sm">
                <label htmlFor={`${inputId}-complete`} className="mb-1 block">{t("editMusicQualityPolicy.albumCompleteness")}</label>
                <SelectInput
                  id={`${inputId}-complete`}
                  className="w-full"
                  disabled={unavailable}
                  value={
                    draft.requireComplete === null
                      ? "inherit"
                      : draft.requireComplete
                        ? "complete"
                        : "partial"
                  }
                  onChange={(event) => {
                    setConfirmed(false);
                    setDraft({
                      ...draft,
                      requireComplete:
                        event.target.value === "inherit" ? null : event.target.value === "complete",
                    });
                    setNotice(null);
                  }}
                >
                  <option value="inherit">{t("editMusicQualityPolicy.inherit")}</option>
                  <option value="complete">{t("editMusicQualityPolicy.completeAlbumRequired")}</option>
                  <option value="partial">{t("editMusicQualityPolicy.partialAlbumAllowed")}</option>
                </SelectInput>
              </div>
              <div className="text-sm">
                <label htmlFor={`${inputId}-format`} className="mb-1 block">{t("editMusicQualityPolicy.minimumFormat")}</label>
                <SelectInput
                  id={`${inputId}-format`}
                  className="w-full"
                  disabled={unavailable}
                  value={draft.minFormatTier ?? "inherit"}
                  onChange={(event) => {
                    setConfirmed(false);
                    setDraft({
                      ...draft,
                      minFormatTier:
                        event.target.value === "inherit"
                          ? null
                          : (event.target.value as "lossless" | "lossy"),
                    });
                    setNotice(null);
                  }}
                >
                  <option value="inherit">{t("editMusicQualityPolicy.inherit")}</option>
                  <option value="lossless">{t("editMusicQualityPolicy.losslessOnly")}</option>
                  <option value="lossy">{t("editMusicQualityPolicy.lossyAllowed")}</option>
                </SelectInput>
              </div>
              <div className="text-sm">
                <label htmlFor={`${inputId}-target`} className="mb-1 block">{t("editMusicQualityPolicy.audioTarget")}</label>
                <SelectInput
                  id={`${inputId}-target`}
                  disabled={unavailable}
                  value={draft.renditionTarget?.codec ?? draft.renditionTarget?.tier ?? "inherit"}
                  onChange={(event) => {
                    const value = event.target.value;
                    const tier =
                      value === "lossless" || value === "lossy"
                        ? value
                        : audioCodecQualityTier(value);
                    if (value !== "inherit" && tier === "unknown") return;
                    setConfirmed(false);
                    setDraft({
                      ...draft,
                      renditionTarget:
                        value === "inherit"
                          ? null
                          : {
                              version: 1,
                              tier: tier as "lossless" | "lossy",
                              ...(value === "lossless" || value === "lossy"
                                ? {}
                                : { codec: value }),
                            },
                    });
                    setNotice(null);
                  }}
                >
                  <option value="inherit">{t("editMusicQualityPolicy.inherit")}</option>
                  <option value="lossless">{t("editMusicQualityPolicy.losslessAudioOnly")}</option>
                  <option value="lossy">{t("editMusicQualityPolicy.lossyAudioOnly")}</option>
                  {["flac", "alac", "mp3", "aac", "opus", "ape", "vorbis"].map((codec) => (
                    <option key={codec} value={codec}>
                      {t("editMusicQualityPolicy.only", { toUpperCase: codec.toUpperCase() })}</option>
                  ))}
                  {draft.renditionTarget?.codec &&
                    !["flac", "alac", "mp3", "aac", "opus", "ape", "vorbis"].includes(
                      draft.renditionTarget.codec
                    ) && (
                      <option value={draft.renditionTarget.codec}>
                        {t("editMusicQualityPolicy.only", { toUpperCase: draft.renditionTarget.codec.toUpperCase() })}</option>
                    )}
                </SelectInput>
              </div>
            </div>
          )}
        </>
      )}
      {targetConflict && (
        <p role="alert" className="mt-4 break-words text-left text-sm text-ink-2">{t("editMusicQualityPolicy.audioTargetConflictsWithThe")}</p>
      )}
      {notice && (
        <p
          role={notice.error ? "alert" : "status"}
          className="mt-4 break-words text-left text-sm text-ink-2"
        >
          {notice.text}
        </p>
      )}
      {artistMode && change && (
        <label className="mt-4 flex items-start gap-2 text-left text-sm">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={unavailable}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          <span>{t("editMusicQualityPolicy.confirmArtistQualityChanges")}</span>
        </label>
      )}

    </WorkspaceDialog>
  );
}
