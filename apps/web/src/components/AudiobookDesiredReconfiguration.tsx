import { audiobookBlockerLabel, audioTierLabel } from "../i18n/semantic-labels.js";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import { useEffect, useRef, useState } from "react";
import {
  API_V1,
  AudioRenditionTargetSchema,
  sessionResponseSchema,
  type AudiobookDesiredSettingsReview,
  type AudiobookQualityPolicy,
} from "@mediarr/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  assertAudiobookDesiredReconfigurationMatches,
  assertAudiobookDesiredReconfigurationPersistence,
  assertAudiobookDesiredReconfigurationPreflight,
  audiobookDesiredReconfigurationActor,
  audiobookDesiredReconfigurationQuery,
  getAudiobookDesiredReconfiguration,
  putAudiobookDesiredReconfiguration,
  type AudiobookDesiredReconfigurationReview,
  type AudiobookDesiredReconfigurationSelection,
} from "../lib/audiobook-desired-reconfiguration.js";
import { Button, SelectInput } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { t } from "../i18n/messages.js";

type ProfileOption = {
  id: string;
  name: string;
  archivedAt: string | null;
  audioPolicy?: AudiobookQualityPolicy | null;
  audioPolicyInvalid?: boolean;
};

type Props = {
  editionId: string;
  pristineReview: AudiobookDesiredSettingsReview;
  session: unknown;
  actorScope: string;
  allowed: boolean;
  profiles: ProfileOption[];
  profilesReady: boolean;
  onPending: (pending: boolean) => void;
  onSaved: (settings: AudiobookDesiredSettingsReview) => void | Promise<void>;
};

const currentSelection = (): AudiobookDesiredReconfigurationSelection => ({
  qualityProfile: { kind: "current" },
  rootFolder: { kind: "current" },
  audioTarget: { kind: "current" },
});
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const targetOptions = (["lossless", "lossy"] as const).flatMap((tier) =>
  [
    undefined,
    ...(tier === "lossless" ? ["flac", "alac", "ape"] : ["aac", "mp3", "opus", "vorbis"]),
  ].map((codec) => ({
    value: JSON.stringify({ version: 1, tier, ...(codec ? { codec } : {}) }),
    label: `${tier === "lossless" ? t("musicRepresentationReadiness.lossless") : t("musicRepresentationReadiness.lossy")} / ${codec?.toUpperCase() ?? "Any codec"}`,
  }))
);

export function AudiobookDesiredReconfiguration({
  editionId,
  pristineReview,
  session,
  actorScope,
  allowed,
  profiles,
  profilesReady,
  onPending,
  onSaved,
}: Props) {
  const client = useQueryClient();
  const [opened, setOpened] = useState(false);
  const [selection, setSelection] = useState(currentSelection);
  const [baseline, setBaseline] = useState<AudiobookDesiredReconfigurationReview | null>(null);
  const baselineRef = useRef<AudiobookDesiredReconfigurationReview | null>(null);
  const baselineActorRef = useRef<string | null>(null);
  const [candidate, setCandidate] = useState<AudiobookDesiredReconfigurationReview | null>(null);
  const [reviewedSelection, setReviewedSelection] = useState("");
  const [reviewedActor, setReviewedActor] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [pending, setPending] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    onPending(pending);
    return () => onPending(false);
  }, [pending, onPending]);
  let actor: string | null = null;
  try {
    actor = audiobookDesiredReconfigurationActor(session);
  } catch {
    /* Unavailable authority keeps the action closed. */
  }
  const selectionKey = JSON.stringify(selection);
  const live = useRef({
    active: true,
    opened,
    epoch: 0,
    allowed,
    actor,
    actorScope,
    editionId,
    selectionKey,
    pending,
  });
  live.current = {
    ...live.current,
    opened,
    allowed,
    actor,
    actorScope,
    editionId,
    selectionKey,
    pending,
  };

  useEffect(() => {
    live.current.active = true;
    const interrupt = () => {
      if (!live.current.opened) return;
      live.current.epoch++;
      setReading(false);
      setCandidate(null);
      setReviewedSelection("");
      setUnknown((current) => current || live.current.pending);
      setError(t("residual.review_interrupted_refresh_the_current_audio_wishes__97e088"));
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") interrupt();
    };
    window.addEventListener("offline", interrupt);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      live.current.active = false;
      live.current.epoch++;
      window.removeEventListener("offline", interrupt);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  useEffect(() => {
    if (!opened || !baselineActorRef.current || baselineActorRef.current === actor) return;
    live.current.epoch++;
    setReading(false);
    baselineRef.current = null;
    baselineActorRef.current = null;
    setBaseline(null);
    setCandidate(null);
    setReviewedSelection("");
    setReviewedActor(null);
    setSelection(currentSelection());
    live.current.selectionKey = JSON.stringify(currentSelection());
    setError(t("residual.current_session_changed_refresh_the_session_and_revi_2db188"));
  }, [actor, opened]);

  const assertCurrent = (boundActor: string, epoch: number, boundSelection: string) => {
    const current = live.current;
    if (
      !current.active ||
      !current.opened ||
      current.epoch !== epoch ||
      !current.allowed ||
      current.actor !== boundActor ||
      current.actorScope !== actorScope ||
      current.editionId !== editionId ||
      current.selectionKey !== boundSelection ||
      !navigator.onLine ||
      document.visibilityState !== "visible"
    )
      throw new Error(t("audiobookDesiredReconfiguration.currentAudiobookWishesOrAdministrator"));
  };

  const readAuthority = async (boundActor: string, epoch: number, boundSelection: string) => {
    assertCurrent(boundActor, epoch, boundSelection);
    const response = await fetch(`${API_V1}/auth/session`, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (response.status !== 200) throw new Error(t("audiobookDesiredReconfiguration.currentAdministratorSessionIsUnavailable"));
    const freshSession = sessionResponseSchema.parse(await response.json());
    assertCurrent(boundActor, epoch, boundSelection);
    const freshActor = audiobookDesiredReconfigurationActor(freshSession);
    if (freshActor !== boundActor) {
      client.setQueryData(["session"], freshSession);
      throw new Error(t("audiobookDesiredReconfiguration.currentSessionChangedRefreshThe"));
    }
    assertCurrent(boundActor, epoch, boundSelection);
    const observeResponse = await fetch(`${API_V1}/operations/observe`, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (observeResponse.status !== 200) throw new Error(t("audiobookDesiredReconfiguration.currentRuntimePolicyIsUnavailable"));
    const observe = (await observeResponse.json()) as { observe?: unknown };
    if (observe.observe !== false)
      throw new Error(t("audiobookDesiredReconfiguration.observeModeIsActiveAudio"));
    assertCurrent(boundActor, epoch, boundSelection);
  };

  const reviewChoices = async (resetBaseline = false, choice = selection) => {
    if (!actor || !allowed || !live.current.opened || reading || pending || live.current.pending)
      return;
    const boundActor = actor;
    const chosen = choice;
    const chosenKey = JSON.stringify(chosen);
    const chosenQuery = audiobookDesiredReconfigurationQuery(chosen);
    const epoch = live.current.epoch;
    setReading(true);
    setCandidate(null);
    setReviewedSelection("");
    setReviewedActor(null);
    setError(null);
    try {
      await readAuthority(boundActor, epoch, chosenKey);
      const reviewed = await getAudiobookDesiredReconfiguration(editionId, chosen);
      assertCurrent(boundActor, epoch, chosenKey);
      const reference = resetBaseline ? null : baselineRef.current;
      if (reference) assertAudiobookDesiredReconfigurationMatches(reference, reviewed, chosen);
      else {
        if (chosenQuery !== "")
          throw new Error(
            t("audiobookDesiredReconfiguration.refreshFromTheCurrentAudio")
          );
        baselineRef.current = reviewed;
        baselineActorRef.current = boundActor;
        setBaseline(reviewed);
      }
      setCandidate(reviewed);
      setReviewedSelection(chosenKey);
      setReviewedActor(boundActor);
      setUnknown(false);
    } catch (cause) {
      if (live.current.active && live.current.epoch === epoch) {
        setCandidate(null);
        setReviewedSelection("");
        setError(cause instanceof Error ? cause.message : t("residual.audio_wishes_could_not_be_reviewed_b6085b"));
      }
    } finally {
      if (live.current.active && live.current.epoch === epoch) setReading(false);
    }
  };

  const openReview = () => {
    if (!allowed || !actor || !profilesReady || opened || pristineReview.editable) return;
    baselineRef.current = null;
    baselineActorRef.current = null;
    setBaseline(null);
    setCandidate(null);
    setReviewedSelection("");
    setReviewedActor(null);
    setSelection(currentSelection());
    setUnknown(false);
    setError(null);
    live.current.opened = true;
    live.current.epoch++;
    live.current.selectionKey = JSON.stringify(currentSelection());
    setOpened(true);
    queueMicrotask(() => void reviewChoices(true, currentSelection()));
  };

  const close = () => {
    if (live.current.pending) return;
    live.current.epoch++;
    live.current.opened = false;
    setOpened(false);
    setCandidate(null);
    setReviewedSelection("");
    setReading(false);
  };

  const recover = async () => {
    if (pending || reading || live.current.pending) return;
    const recoveryEpoch = live.current.epoch;
    let refreshedActor: string | null = null;
    try {
      // A background session refetch temporarily closes the parent's access gate. Read directly
      // so recovery can bind the current session without racing that transient loading state.
      const response = await fetch(`${API_V1}/auth/session`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.status !== 200) throw new Error(t("audiobookDesiredReconfiguration.currentAdministratorSessionIsUnavailable"));
      const refreshedSession = sessionResponseSchema.parse(await response.json());
      if (!live.current.active || !live.current.opened || live.current.epoch !== recoveryEpoch)
        return;
      refreshedActor = audiobookDesiredReconfigurationActor(refreshedSession);
      client.setQueryData(["session"], refreshedSession);
    } catch {
      /* Reopening stays unavailable until a valid administrator session exists. */
    }
    if (!live.current.active || !live.current.opened || live.current.epoch !== recoveryEpoch)
      return;
    if (!actor || refreshedActor !== actor) {
      close();
      return;
    }
    const initial = currentSelection();
    baselineRef.current = null;
    baselineActorRef.current = null;
    setBaseline(null);
    setSelection(initial);
    setUnknown(false);
    setError(null);
    live.current.epoch++;
    live.current.selectionKey = JSON.stringify(initial);
    await reviewChoices(true, initial);
  };

  const changeSelection = (next: AudiobookDesiredReconfigurationSelection) => {
    live.current.epoch++;
    setSelection(next);
    setCandidate(null);
    setReviewedSelection("");
    setReviewedActor(null);
    setError(null);
    live.current.selectionKey = JSON.stringify(next);
  };

  const save = async () => {
    if (
      !actor ||
      !allowed ||
      !candidate?.canSave ||
      reviewedSelection !== selectionKey ||
      reviewedActor !== actor ||
      baselineActorRef.current !== actor ||
      !baselineRef.current ||
      same(candidate.settings.assignment, candidate.settings.snapshot.assignment) ||
      pending ||
      live.current.pending ||
      reading ||
      unknown
    )
      return;
    const boundActor = actor;
    const reviewed = candidate;
    const chosen = selection;
    const chosenKey = selectionKey;
    const epoch = live.current.epoch;
    let sent = false;
    live.current.pending = true;
    setPending(true);
    setError(null);
    try {
      await readAuthority(boundActor, epoch, chosenKey);
      const fresh = await getAudiobookDesiredReconfiguration(editionId, chosen);
      assertCurrent(boundActor, epoch, chosenKey);
      assertAudiobookDesiredReconfigurationPreflight(reviewed, fresh);
      if (!fresh.canSave)
        throw new Error((fresh.reason ? applicationDisplayMessage(fresh.reason, fresh.reasonMessage) : null) ?? t("audiobookDesiredReconfiguration.currentEditionStateDoesNot"));
      await readAuthority(boundActor, epoch, chosenKey);
      sent = true;
      const acknowledged = await putAudiobookDesiredReconfiguration(editionId, fresh, chosen);
      assertCurrent(boundActor, epoch, chosenKey);
      const persisted = await getAudiobookDesiredReconfiguration(editionId, chosen);
      assertCurrent(boundActor, epoch, chosenKey);
      assertAudiobookDesiredReconfigurationPersistence(persisted, acknowledged);
      baselineRef.current = persisted;
      baselineActorRef.current = boundActor;
      setBaseline(persisted);
      await onSaved(persisted.settings);
      live.current.pending = false;
      close();
    } catch (cause) {
      if (live.current.active) {
        setCandidate(null);
        setReviewedSelection("");
        setUnknown(sent);
        setError(
          sent
            ? t("residual.save_outcome_is_unconfirmed_refresh_and_review_curre_cb7ee7")
            : cause instanceof Error
              ? cause.message
              : t("residual.audio_wishes_could_not_be_saved_review_again_491640")
        );
      }
    } finally {
      live.current.pending = false;
      if (live.current.active) setPending(false);
    }
  };

  if (pristineReview.editionId !== editionId || pristineReview.editable) return null;
  const blocked = pending || reading || unknown;
  const usableProfiles = profiles.filter(
    (profile) => profile.audioPolicy && !profile.audioPolicyInvalid && !profile.archivedAt
  );
  const canSave = Boolean(
    candidate?.canSave &&
    reviewedSelection === selectionKey &&
    reviewedActor === actor &&
    baselineActorRef.current === actor &&
    baseline &&
    !same(candidate.settings.assignment, candidate.settings.snapshot.assignment)
  );
  const sessionRecovery = !actor || /session|administrator access/i.test(error ?? "");

  return (
    <>
      <Button disabled={!allowed || !actor || !profilesReady} onClick={openReview}>
        <UiIcon name="tune" />{t("audiobookDesiredReconfiguration.changeAudioWishes")}</Button>
      <WorkspaceDialog
        open={opened}
        onClose={close}
        title={t("audiobookDesiredReconfiguration.changeAudioWishes2")}
        description={t("audiobookDesiredReconfiguration.reviewMetadataChoicesForThis")}
        width="2xl"
        closeDisabled={pending}
      >
        <div className="grid min-w-0 gap-4">
          <div className="grid min-w-0 gap-3 md:grid-cols-3">
            <label className="grid min-w-0 gap-1 text-meta text-ink-2">{t("audiobookDesiredReconfiguration.qualityProfile")}<SelectInput
                aria-label={t("audiobookDesiredReconfiguration.reconfigurationQualityProfile")}
                value={
                  selection.qualityProfile.kind === "value"
                    ? selection.qualityProfile.value
                    : selection.qualityProfile.kind
                }
                disabled={blocked || !profilesReady}
                onChange={(event) => {
                  const value = event.target.value;
                  changeSelection({
                    ...selection,
                    qualityProfile:
                      value === "current" || value === "default"
                        ? { kind: value }
                        : { kind: "value", value },
                  });
                }}
              >
                <option value="current">{t("audiobookDesiredReconfiguration.currentAssignment")}</option>
                <option value="default">{t("audiobookDesiredReconfiguration.defaultProfile")}</option>
                {usableProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </SelectInput>
            </label>
            <label className="grid min-w-0 gap-1 text-meta text-ink-2">{t("audiobookDesiredReconfiguration.libraryRoot")}<SelectInput
                aria-label={t("audiobookDesiredReconfiguration.reconfigurationLibraryRoot")}
                value={
                  selection.rootFolder.kind === "value"
                    ? selection.rootFolder.value
                    : selection.rootFolder.kind
                }
                disabled={blocked}
                onChange={(event) => {
                  const value = event.target.value;
                  changeSelection({
                    ...selection,
                    rootFolder:
                      value === "current" || value === "default"
                        ? { kind: value }
                        : { kind: "value", value },
                  });
                }}
              >
                <option value="current">{t("audiobookDesiredReconfiguration.currentAssignment")}</option>
                <option value="default">{t("audiobookDesiredReconfiguration.defaultAudioRoot")}</option>
                {(candidate ?? baseline)?.settings.rootOptions.map((root) => (
                  <option key={root.id} value={root.id}>
                    {root.label}
                  </option>
                ))}
              </SelectInput>
            </label>
            <label className="grid min-w-0 gap-1 text-meta text-ink-2">{t("audiobookDesiredReconfiguration.technicalGoal")}<SelectInput
                aria-label={t("audiobookDesiredReconfiguration.reconfigurationTechnicalGoal")}
                value={
                  selection.audioTarget.kind === "target"
                    ? JSON.stringify(selection.audioTarget.value)
                    : selection.audioTarget.kind
                }
                disabled={blocked}
                onChange={(event) => {
                  const value = event.target.value;
                  changeSelection({
                    ...selection,
                    audioTarget:
                      value === "current" || value === "default"
                        ? { kind: value }
                        : {
                            kind: "target",
                            value: AudioRenditionTargetSchema.parse(JSON.parse(value)),
                          },
                  });
                }}
              >
                <option value="current">{t("audiobookDesiredReconfiguration.currentAssignment")}</option>
                <option value="default">{t("audiobookDesiredReconfiguration.profileTarget")}</option>
                {targetOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </label>
          </div>
          {reading && <p role="status">{t("audiobookDesiredReconfiguration.reviewingCurrentEditionState")}</p>}
          {candidate && reviewedSelection === selectionKey && (
            <>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-meta">
                <dt>{t("audiobookDesiredReconfiguration.profile")}</dt>
                <dd className="break-words">
                  {profiles.find((item) => item.id === candidate.settings.resolvedProfileId)
                    ?.name ?? t("audiobookDesiredReconfiguration.defaultProfile")}
                </dd>
                <dt>{t("audiobookDesiredReconfiguration.libraryRoot")}</dt>
                <dd className="break-all">{candidate.settings.libraryRoot}</dd>
                <dt>{t("audiobookDesiredReconfiguration.technicalGoal")}</dt>
                <dd>
                  {audioTierLabel(candidate.settings.audioPolicy.target.tier)} /{" "}
                  {candidate.settings.audioPolicy.target.codec?.toUpperCase() ?? t("audiobookDesiredReconfiguration.anyCodec")}
                </dd>
                <dt>{t("audiobookDesiredReconfiguration.files")}</dt>
                <dd>{t("audiobookDesiredReconfiguration.unchanged")}</dd>
              </dl>
              {!candidate.canSave && (
                <p role="status" className="text-ink-2">
                  {(candidate.reason ? applicationDisplayMessage(candidate.reason, candidate.reasonMessage) : null) ??
                    (candidate.readiness.blockers.map(audiobookBlockerLabel).join(", ") ||
                      t("audiobookDesiredReconfiguration.currentEditionStateIsRead"))}
                </p>
              )}
              {candidate.readiness.blockers.length > 0 && (
                <p className="break-words text-meta text-ink-2">
                  {candidate.readiness.blockers.map(audiobookBlockerLabel).join(", ")}
                </p>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="break-words text-meta text-danger">
              {error}
            </p>
          )}
          {unknown && (
            <p role="status" className="text-meta">{t("audiobookDesiredReconfiguration.theSaveWasNotReplayed")}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2 border-t border-rule pt-3">
            <Button variant="ghost" disabled={pending} onClick={close}>{t("audiobookDesiredReconfiguration.close")}</Button>
            {unknown || sessionRecovery || Boolean(error) ? (
              <Button
                variant="secondary"
                disabled={pending || reading || !allowed || (sessionRecovery && !actor)}
                onClick={() => void recover()}
              >
                <UiIcon name="refresh" />{" "}
                {sessionRecovery ? t("audiobookDesiredReconfiguration.refreshSessionAndReview") : t("audiobookDesiredReconfiguration.refreshCurrentWishes")}
              </Button>
            ) : (
              <>
                <Button
                  variant="secondary"
                  disabled={blocked || !allowed || !actor}
                  onClick={() => void reviewChoices()}
                >
                  <UiIcon name="fact_check" />{" "}
                  {candidate ? t("audiobookDesiredReconfiguration.reviewChoicesAgain") : t("audiobookDesiredReconfiguration.reviewChoices")}
                </Button>
                <Button
                  variant="primary"
                  disabled={!canSave || blocked || !allowed || !actor}
                  onClick={() => void save()}
                >
                  <UiIcon name="save" /> {pending ? t("audiobookDesiredReconfiguration.saving") : t("audiobookDesiredReconfiguration.saveAudioWishes")}
                </Button>
              </>
            )}
          </div>
        </div>
      </WorkspaceDialog>
    </>
  );
}
