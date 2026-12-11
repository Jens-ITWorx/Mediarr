import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useMutation, useQuery } from "@tanstack/react-query";
import type {
  MusicRenditionDesiredAcquisitionReview,
  MusicRenditionDesiredSettingsReview,
} from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import {
  musicRenditionAcquisitionPublicReason,
  musicRenditionAcquisitionRootLabel,
} from "../lib/music-rendition-acquisition.js";
import {
  MUSIC_DESIRED_AUDIO_GOALS,
  musicDesiredAudioGoalKey,
  musicRenditionDesiredAcquireBody,
  musicRenditionDesiredAcquirePath,
  musicRenditionDesiredAcquisitionReviewPath,
  musicRenditionDesiredReviewsMatch,
  musicRenditionDesiredSettingsPath,
  musicRenditionDesiredSettingsSavePath,
  musicRenditionDesiredSettingsWriteBody,
  parseMusicRenditionDesiredAcquisitionAck,
  parseMusicRenditionDesiredAcquisitionReview,
  parseMusicRenditionDesiredSettingsReview,
  parseMusicRenditionDesiredSnapshot,
  type MusicRenditionDesiredSelection,
} from "../lib/music-rendition-desired.js";
import {
  musicRepresentationPolicySource,
  musicRepresentationTarget,
} from "../lib/music-representation-readiness.js";
import { Button, FormField, SelectInput } from "./ui/index.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();
type Ticket<T> = Readonly<{ review: T; actorId: string; generation: number; key: string }>;

function Quality({ review }: { review: MusicRenditionDesiredSettingsReview["quality"] }) {
  return (
    <>
      <dt className="text-ink-3">{t("musicRenditionDesired.completeness")}</dt>
      <dd>
        {review.requireComplete.value ? t("musicRenditionDesired.completeAlbum") : t("musicRenditionDesired.partialAllowed")} (
        {musicRepresentationPolicySource(review.requireComplete.source)})
      </dd>
      <dt className="text-ink-3">{t("musicRenditionDesired.minimumQuality")}</dt>
      <dd>
        {review.minFormatTier.value === "lossless" ? t("musicRenditionDesired.lossless") : t("musicRenditionDesired.lossy")} (
        {musicRepresentationPolicySource(review.minFormatTier.source)})
      </dd>
    </>
  );
}

export function MusicRenditionDesired({
  albumId,
  albumTitle,
  editionId,
  representationId,
  slotKey,
  parentCurrent,
  onBack,
  onPostPending,
  onChanged,
}: {
  albumId: string;
  albumTitle: string;
  editionId: string;
  representationId: string;
  slotKey: string;
  parentCurrent: boolean;
  onBack: () => void;
  onPostPending: (pending: boolean) => void;
  onChanged: () => Promise<unknown>;
}) {
  const session = useSession();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const actorUserId = session.data?.user.id ?? null;
  const isAdmin = session.isSuccess && !session.isError && session.data?.user.role === "admin";
  const context = actorUserId ? { albumId, editionId, representationId, actorUserId } : null;
  const [selection, setSelection] = useState<MusicRenditionDesiredSelection>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [busy, setBusy] = useState<"save" | "acquire" | null>(null);
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const confirmedRef = useRef<string | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const scope = JSON.stringify([albumId, editionId, representationId, actorUserId, parentCurrent]);
  const scopeRef = useRef(scope);
  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    generation.current++;
    confirmedRef.current = null;
  }
  useEffect(() => {
    alive.current = true;
    const unsubscribe = onlineManager.subscribe(() => {
      generation.current++;
      confirmedRef.current = null;
      setConfirmedKey(null);
    });
    return () => {
      alive.current = false;
      generation.current++;
      unsubscribe();
    };
  }, []);
  const enabled = Boolean(online && parentCurrent && isAdmin && context);

  const settings = useQuery({
    queryKey: [
      "music-desired-settings",
      albumId,
      editionId,
      representationId,
      actorUserId,
      selection,
    ],
    enabled,
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) =>
      parseMusicRenditionDesiredSettingsReview(
        await api<unknown>(
          musicRenditionDesiredSettingsPath(albumId, representationId, editionId, selection),
          { signal }
        ),
        context!
      ),
  });
  const acquisition = useQuery({
    queryKey: ["music-desired-acquisition", albumId, editionId, representationId, actorUserId],
    enabled,
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) =>
      parseMusicRenditionDesiredAcquisitionReview(
        await api<unknown>(
          musicRenditionDesiredAcquisitionReviewPath(albumId, representationId, editionId),
          { signal }
        ),
        context!
      ),
  });
  const currentSettings =
    enabled && settings.isSuccess && settings.fetchStatus === "idle" ? settings.data : null;
  const currentAcquisition =
    enabled && acquisition.isSuccess && acquisition.fetchStatus === "idle"
      ? acquisition.data
      : null;
  const acquisitionKey = currentAcquisition
    ? JSON.stringify([scope, generation.current, currentAcquisition.reviewToken])
    : null;
  const unchanged =
    currentSettings?.snapshot.source === "desired" &&
    JSON.stringify(currentSettings.snapshot.assignment) ===
      JSON.stringify(currentSettings.assignment);

  const ticketCurrent = <T,>(ticket: Ticket<T>) =>
    alive.current &&
    onlineManager.isOnline() &&
    generation.current === ticket.generation &&
    session.data?.user.id === ticket.actorId;

  const save = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: Ticket<MusicRenditionDesiredSettingsReview>) => {
      let sent = false;
      try {
        const [actor, fresh] = await Promise.all([session.refetch(), settings.refetch()]);
        if (
          !ticketCurrent(ticket) ||
          actor.data?.user.id !== ticket.actorId ||
          actor.data.user.role !== "admin" ||
          !fresh.data ||
          !musicRenditionDesiredReviewsMatch(fresh.data, ticket.review) ||
          !fresh.data.editable
        )
          throw new Error(t("musicRenditionDesired.reviewChanged"));
        onPostPending(true);
        sent = true;
        parseMusicRenditionDesiredSnapshot(
          await api<unknown>(musicRenditionDesiredSettingsSavePath(albumId, representationId), {
            method: "PUT",
            body: JSON.stringify(musicRenditionDesiredSettingsWriteBody(ticket.review)),
          }),
          { albumId, editionId, representationId }
        );
        if (ticketCurrent(ticket)) {
          setNotice(t("residual.desired_settings_saved_prepared_material_is_unchange_998b6c"));
          setSelection({});
          generation.current++;
          confirmedRef.current = null;
          setConfirmedKey(null);
          void settings.refetch();
          void acquisition.refetch();
          void onChanged().catch(() => undefined);
        }
      } catch {
        if (ticketCurrent(ticket)) {
          setNotice(
            sent
              ? t("residual.the_save_could_not_be_verified_refresh_before_anothe_0e6e15")
              : t("residual.administrator_access_or_the_reviewed_settings_change_000540")
          );
          if (sent) setUncertain(true);
        }
      } finally {
        if (sent) onPostPending(false);
        if (alive.current) setBusy(null);
      }
    },
  });

  const acquire = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: Ticket<MusicRenditionDesiredAcquisitionReview>) => {
      let sent = false;
      const current = () => ticketCurrent(ticket) && confirmedRef.current === ticket.key;
      try {
        const [actor, fresh, mode, observe] = await Promise.all([
          session.refetch(),
          acquisition.refetch(),
          api<{ semantics?: { mode?: unknown } }>("/operations/mode"),
          api<{ observe?: unknown }>("/operations/observe"),
        ]);
        if (
          !current() ||
          actor.data?.user.id !== ticket.actorId ||
          actor.data.user.role !== "admin" ||
          !fresh.data ||
          !musicRenditionDesiredReviewsMatch(fresh.data, ticket.review) ||
          !fresh.data.access.canAcquire ||
          mode?.semantics?.mode !== "normal" ||
          observe?.observe !== false
        )
          throw new Error(t("musicRenditionDesired.reviewChanged"));
        onPostPending(true);
        sent = true;
        const ack = parseMusicRenditionDesiredAcquisitionAck(
          await api<unknown>(musicRenditionDesiredAcquirePath(albumId, representationId), {
            method: "POST",
            body: JSON.stringify(musicRenditionDesiredAcquireBody(ticket.review)),
          }),
          ticket.review
        );
        if (ticketCurrent(ticket)) {
          setNotice(
            ack.disposition === "queued"
              ? t("residual.desired_acquisition_queued_for_this_track_862430")
              : t("residual.desired_acquisition_was_already_queued_for_this_trac_57d529")
          );
          void acquisition.refetch();
          void onChanged().catch(() => undefined);
        }
      } catch {
        if (ticketCurrent(ticket)) {
          setNotice(
            sent
              ? t("residual.the_acquisition_acknowledgement_could_not_be_verifie_617ba7")
              : t("residual.administrator_access_runtime_mode_or_the_reviewed_tr_e50989")
          );
          if (sent) setUncertain(true);
        }
      } finally {
        confirmedRef.current = null;
        if (alive.current) setConfirmedKey(null);
        if (sent) onPostPending(false);
        if (alive.current) setBusy(null);
      }
    },
  });

  const beginSave = () => {
    if (busy || uncertain || !currentSettings?.editable || unchanged || !isAdmin || !actorUserId)
      return;
    setBusy("save");
    setNotice(null);
    save.mutate(
      Object.freeze({
        review: structuredClone(currentSettings),
        actorId: actorUserId,
        generation: generation.current,
        key: currentSettings.reviewToken,
      })
    );
  };
  const beginAcquire = () => {
    if (
      busy ||
      uncertain ||
      !currentAcquisition?.access.canAcquire ||
      !acquisitionKey ||
      confirmedRef.current !== acquisitionKey ||
      !isAdmin ||
      !actorUserId
    )
      return;
    setBusy("acquire");
    setNotice(null);
    acquire.mutate(
      Object.freeze({
        review: structuredClone(currentAcquisition),
        actorId: actorUserId,
        generation: generation.current,
        key: acquisitionKey,
      })
    );
  };
  const refresh = async () => {
    if (busy || !online) return;
    generation.current++;
    confirmedRef.current = null;
    setConfirmedKey(null);
    setNotice(null);
    const [a, b] = await Promise.all([settings.refetch(), acquisition.refetch()]);
    if (alive.current && a.isSuccess && b.isSuccess) setUncertain(false);
  };
  const choose = (patch: MusicRenditionDesiredSelection) => {
    generation.current++;
    setSelection((previous) => ({ ...previous, ...patch }));
  };

  const loading = settings.isFetching || acquisition.isFetching;
  const goalKey = currentSettings
    ? musicDesiredAudioGoalKey(currentSettings.assignment.audioTarget)
    : "";
  const goals = MUSIC_DESIRED_AUDIO_GOALS.some(
    (goal) => musicDesiredAudioGoalKey(goal.value) === goalKey
  )
    ? MUSIC_DESIRED_AUDIO_GOALS
    : currentSettings
      ? [
          ...MUSIC_DESIRED_AUDIO_GOALS,
          {
            label: musicRepresentationTarget(currentSettings.assignment.audioTarget),
            value: currentSettings.assignment.audioTarget,
          },
        ]
      : MUSIC_DESIRED_AUDIO_GOALS;
  const controlsDisabled = busy !== null || uncertain || !online || !parentCurrent || loading;

  return (
    <div className="min-w-0 text-left text-meta text-ink-2">
      <div className="mb-3 flex min-w-0 items-start justify-between gap-3 border-b border-rule pb-3">
        <div className="min-w-0">
          <h3 className="break-words text-body font-medium text-ink [overflow-wrap:anywhere]">{t("musicRenditionDesired.desiredSettings")}</h3>
          <p className="mt-1 break-words [overflow-wrap:anywhere]">
            {albumTitle} · <span className="">{slotKey}</span>
          </p>
        </div>
        <Button
          variant="ghost"
          className="flex w-11 shrink-0 items-center justify-center px-0"
          aria-label={t("musicRenditionDesired.refreshDesiredSettings")}
          title={t("musicRenditionDesired.refreshDesiredSettings")}
          disabled={loading || busy !== null || !online}
          onClick={() => void refresh()}
        >
          <UiIcon name="refresh" />
        </Button>
      </div>

      <div aria-busy={loading}>
        {!online ? (
          <p className="break-words border-l-2 border-danger py-2 pl-3" role="status">{t("musicRenditionDesired.networkConnectionUnavailable")}</p>
        ) : !parentCurrent ? (
          <p className="break-words border-l-2 border-warning py-2 pl-3" role="status">{t("musicRenditionDesired.thisPreparedSlotIsNo")}</p>
        ) : !isAdmin ? (
          <p className="break-words border-l-2 border-warning py-2 pl-3" role="status">{t("musicRenditionDesired.administratorAccessIsRequiredFor")}</p>
        ) : settings.isError || acquisition.isError ? (
          <p className="break-words border-l-2 border-danger py-2 pl-3" role="status">{t("musicRenditionDesired.desiredSettingsCouldNotBe")}</p>
        ) : !currentSettings || !currentAcquisition ? (
          <p className="py-3" role="status">{t("musicRenditionDesired.checkingDesiredSettings")}</p>
        ) : (
          <>
            <section
              aria-labelledby="desired-settings-heading"
              className="border-b border-rule pb-3"
            >
              <h4 id="desired-settings-heading" className="mb-2 text-ui font-medium text-ink">{t("musicRenditionDesired.wishForFutureAcquisitions")}</h4>
              <p className="mb-3 text-ink-3">
                {t("musicRenditionDesired.savingNeverMovesDeletesOr", { value: currentSettings.snapshot.source === "desired"
                  ? t("residual.saved_wish_revision_value0_790539", { value0: currentSettings.snapshot.sequence })
                  : t("residual.no_separate_wish_yet_the_prepared_slot_settings_appl_2fc244") })}</p>
              <div className="grid min-w-0 gap-3 md:grid-cols-3">
                <FormField label={t("musicRenditionDesired.libraryRoot")} htmlFor="desired-root">
                  <SelectInput
                    id="desired-root"
                    value={currentSettings.assignment.rootFolderId}
                    disabled={controlsDisabled}
                    onChange={(event) => choose({ rootFolderId: event.target.value })}
                  >
                    {currentSettings.rootOptions.map((root) => (
                      <option key={root.id} value={root.id}>
                        {musicRenditionAcquisitionRootLabel(root.label)}
                      </option>
                    ))}
                  </SelectInput>
                </FormField>
                <FormField label={t("musicRenditionDesired.representationProfile")} htmlFor="desired-profile">
                  <SelectInput
                    id="desired-profile"
                    value={currentSettings.assignment.profileId}
                    disabled={controlsDisabled}
                    onChange={(event) => choose({ profileId: event.target.value })}
                  >
                    {currentSettings.profileOptions.map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {profile.label}
                      </option>
                    ))}
                  </SelectInput>
                </FormField>
                <FormField label={t("musicRenditionDesired.audioGoal")} htmlFor="desired-goal">
                  <SelectInput
                    id="desired-goal"
                    value={goalKey}
                    disabled={controlsDisabled}
                    onChange={(event) => {
                      const goal = goals.find(
                        (option) => musicDesiredAudioGoalKey(option.value) === event.target.value
                      );
                      if (goal) choose({ audioTarget: goal.value });
                    }}
                  >
                    {goals.map((goal) => (
                      <option
                        key={musicDesiredAudioGoalKey(goal.value)}
                        value={musicDesiredAudioGoalKey(goal.value)}
                      >
                        {goal.label}
                      </option>
                    ))}
                  </SelectInput>
                </FormField>
              </div>
              {(currentSettings.rootOptionsTruncated ||
                currentSettings.profileOptionsTruncated) && (
                <p className="mt-2 text-ink-3">{t("musicRenditionDesired.onlyTheFirst64Options")}</p>
              )}
              <dl className="mt-3 grid min-w-0 grid-cols-[minmax(7rem,0.8fr)_minmax(0,1.5fr)] gap-x-3 gap-y-2 [overflow-wrap:anywhere]">
                <Quality review={currentSettings.quality} />
              </dl>
              {currentSettings.reason && (
                <p className="mt-3 break-words border-l-2 border-warning py-2 pl-3" role="status">
                  {musicRenditionAcquisitionPublicReason(currentSettings.reason, currentSettings.reasonMessage)}
                </p>
              )}

            </section>

            <section aria-labelledby="desired-acquire-heading" className="pt-3">
              <h4 id="desired-acquire-heading" className="mb-2 text-ui font-medium text-ink">{t("musicRenditionDesired.acquireTheNextDesiredTrack")}</h4>
              <dl className="grid min-w-0 grid-cols-[minmax(7rem,0.8fr)_minmax(0,1.5fr)] gap-x-3 gap-y-2 [overflow-wrap:anywhere]">
                <dt className="text-ink-3">{t("musicRenditionDesired.track")}</dt>
                <dd>
                  {currentAcquisition.track
                    ? `${currentAcquisition.track.discNumber}-${currentAcquisition.track.trackNumber} ${currentAcquisition.track.title}`
                    : t("musicRenditionDesired.none")}
                </dd>
                <dt className="text-ink-3">{t("musicRenditionDesired.libraryRoot")}</dt>
                <dd>{musicRenditionAcquisitionRootLabel(currentAcquisition.root.label)}</dd>
                <dt className="text-ink-3">{t("musicRenditionDesired.audioGoal")}</dt>
                <dd>{musicRepresentationTarget(currentAcquisition.audioGoal)}</dd>
                <dt className="text-ink-3">{t("musicRenditionDesired.tracks")}</dt>
                <dd>
                  {t("musicRenditionDesired.ofUnmapped", { unmapped: currentAcquisition.tracks.unmapped, total: currentAcquisition.tracks.total })}</dd>
              </dl>
              {!currentAcquisition.access.canAcquire ? (
                <p className="mt-3 break-words border-l-2 border-warning py-2 pl-3" role="status">
                  {musicRenditionAcquisitionPublicReason(currentAcquisition.access.reason, currentAcquisition.access.reasonMessage)}
                </p>
              ) : (
                <div className="mt-3">
                  <label className="flex min-w-0 items-start gap-2 text-ink">
                    <input
                      className="mt-0.5 shrink-0"
                      type="checkbox"
                      checked={confirmedKey === acquisitionKey}
                      disabled={controlsDisabled}
                      onChange={(event) => {
                        const next = event.target.checked ? acquisitionKey : null;
                        confirmedRef.current = next;
                        setConfirmedKey(next);
                      }}
                    />
                    <span className="min-w-0 break-words [overflow-wrap:anywhere]">{t("musicRenditionDesired.confirmAcquisitionOfThisExact")}</span>
                  </label>
                  <Button
                    variant="secondary"
                    className="mt-3"
                    disabled={controlsDisabled || confirmedKey !== acquisitionKey}
                    onClick={beginAcquire}
                  >
                    <UiIcon name="download" />
                    {busy === "acquire"
                      ? t("musicRenditionDesired.confirmingAcquisition")
                      : t("musicRenditionDesired.confirmDesiredAcquisition")}
                  </Button>
                </div>
              )}
            </section>
          </>
        )}
      </div>

      <DirtyFormActions surface="nested-dialog" dirty={Object.keys(selection).length > 0 || busy === "save" || uncertain} busy={busy !== null} label={t("musicRenditionDesired.desiredSettings")} onCancel={() => setSelection({})} className="mt-3 flex flex-wrap gap-2">
        <Button variant="secondary" disabled={controlsDisabled || !isAdmin || !currentSettings?.editable || unchanged} onClick={beginSave}>
          <UiIcon name="save" />
          {busy === "save" ? t("musicRenditionDesired.savingDesiredSettings") : t("musicRenditionDesired.saveDesiredSettings")}
        </Button>
      </DirtyFormActions>

      {notice && (
        <p className="mt-3 break-words border-l-2 border-rule-strong py-2 pl-3" role="status">
          {notice}
        </p>
      )}
      {uncertain && (
        <p className="mt-2 break-words text-danger" role="alert">{t("musicRenditionDesired.theRequestMayHaveBeen")}</p>
      )}
      <div className="mt-4 flex flex-wrap gap-2 border-t border-rule pt-3">
        <Button variant="ghost" disabled={busy !== null} onClick={onBack}>
          <UiIcon name="arrow_back" />{t("musicRenditionDesired.backToRepresentations")}</Button>
      </div>
    </div>
  );
}
