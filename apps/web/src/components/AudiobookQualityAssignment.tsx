import { formatBytes } from "../lib/format.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AudioRenditionTargetSchema,
  sessionResponseSchema,
  type AudiobookQualityPolicy,
  type AudiobookDesiredSettingsReview,
} from "@mediarr/contracts";
import { api } from "../lib/api.js";
import {
  audiobookDesiredSettingsPath,
  audiobookDesiredSettingsQuery,
  assertAudiobookDesiredPersistence,
  assertAudiobookDesiredReviewMatches,
  parseAudiobookDesiredSettingsReview,
  putAudiobookDesiredSettings,
  type AudiobookDesiredSettingsSelection,
  type DesiredChoice,
} from "../lib/audiobook-desired-settings.js";
import { Button, SelectInput } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { useSession } from "../auth.js";
import { AudiobookDesiredReconfiguration } from "./AudiobookDesiredReconfiguration.js";
import { t } from "../i18n/messages.js";

type Props = { editionId: string; detailReady: boolean; canEdit: boolean };
type EditorProps = Props & { session: unknown };
type Profile = {
  id: string;
  name: string;
  archivedAt: string | null;
  audioPolicy?: AudiobookQualityPolicy | null;
  audioPolicyInvalid?: boolean;
};
const choice = (value: string): DesiredChoice<string> =>
  value === "current" || value === "default" ? { kind: value } : { kind: "value" as const, value };

export function AudiobookQualityAssignment(props: Props) {
  const session = useSession();
  const actor = session.data;
  const scope = JSON.stringify([
    props.editionId,
    actor?.user.id,
    actor?.user.role,
    actor?.expiresAt,
  ]);
  return (
    <DesiredSettingsEditor
      key={scope}
      {...props}
      session={session.data}
      actorId={actor?.user.role === "admin" ? actor.user.id : null}
      actorScope={scope}
    />
  );
}

function DesiredSettingsEditor({
  editionId,
  detailReady,
  canEdit,
  session,
  actorId,
  actorScope,
}: EditorProps & { actorId: string | null; actorScope: string }) {
  const client = useQueryClient();
  const [opened, setOpened] = useState(false);
  const [profile, setProfile] = useState("current");
  const [root, setRoot] = useState("current");
  const [target, setTarget] = useState("current");
  const [reconfigured, setReconfigured] = useState(false);
  const [reconfigurationPending, setReconfigurationPending] = useState(false);
  const live = useRef({ active: true, opened, canEdit, detailReady, actorId });
  useEffect(() => {
    live.current.active = true;
    return () => {
      live.current.active = false;
    };
  }, []);
  live.current = { ...live.current, opened, canEdit, detailReady, actorId };
  const selection: AudiobookDesiredSettingsSelection = {
    qualityProfile: choice(profile),
    rootFolder: choice(root),
    audioTarget:
      target === "current" || target === "default"
        ? { kind: target }
        : { kind: "target", value: AudioRenditionTargetSchema.parse(JSON.parse(target)) },
  };
  const query = audiobookDesiredSettingsQuery(selection);
  const endpoint = audiobookDesiredSettingsPath(editionId);
  const prefix = ["audiobook-desired-settings", editionId, actorScope];
  const read = async (suffix = "") =>
    parseAudiobookDesiredSettingsReview(await api<unknown>(`${endpoint}${suffix}`), editionId);
  const profiles = useQuery({
    queryKey: ["policy-profiles", actorScope],
    queryFn: () => api<{ profiles: Profile[] }>("/policy/profiles"),
    enabled: opened && detailReady && Boolean(actorId),
    retry: false,
  });
  const baseline = useQuery({
    queryKey: [...prefix, "baseline"],
    queryFn: () => read(),
    enabled: opened && detailReady && Boolean(actorId),
    retry: false,
  });
  const key = [...prefix, "candidate", query, baseline.data?.snapshot.revision];
  const review = useQuery({
    queryKey: key,
    queryFn: async () => {
      const value = await read(query);
      if (baseline.isSuccess)
        assertAudiobookDesiredReviewMatches(value, baseline.data.snapshot, selection);
      return value;
    },
    enabled: opened && detailReady && Boolean(actorId),
    retry: false,
  });
  const assertAccess = () => {
    const current = live.current;
    if (
      !current.active ||
      !current.opened ||
      !current.canEdit ||
      !current.detailReady ||
      current.actorId !== actorId ||
      !actorId
    )
      throw new Error(t("audiobookQualityAssignment.currentEditionPermissionsAreUnavailable"));
  };
  const save = useMutation({
    retry: false,
    mutationFn: async (value: AudiobookDesiredSettingsReview) => {
      assertAccess();
      if (!value.editable || value.editionId !== editionId)
        throw new Error(t("audiobookQualityAssignment.thisEditionRequiresSeparateReviewed"));
      const freshSession = sessionResponseSchema.parse(await api<unknown>("/auth/session"));
      const freshObserve = await api<{ observe: boolean }>("/operations/observe");
      assertAccess();
      if (
        freshSession.user.id !== actorId ||
        freshSession.user.role !== "admin" ||
        JSON.stringify([
          editionId,
          freshSession.user.id,
          freshSession.user.role,
          freshSession.expiresAt,
        ]) !== actorScope ||
        freshObserve.observe !== false
      )
        throw new Error(t("audiobookQualityAssignment.currentEditionPermissionsAreUnavailable"));
      const fresh = await read(query);
      assertAccess();
      if (JSON.stringify(fresh) !== JSON.stringify(value))
        throw new Error(t("audiobookQualityAssignment.audioSettingsChangedReviewCurrent"));
      const acknowledged = await putAudiobookDesiredSettings(editionId, fresh, selection);
      assertAccess();
      const persisted = await read();
      assertAccess();
      assertAudiobookDesiredPersistence(persisted, acknowledged);
      return persisted;
    },
    onSuccess: async (persisted) => {
      if (!live.current.active) return;
      client.setQueryData([...prefix, "baseline"], persisted);
      setProfile("current");
      setRoot("current");
      setTarget("current");
      await client.invalidateQueries({ queryKey: ["audiobook", editionId] });
    },
  });
  const settled =
    opened &&
    detailReady &&
    !baseline.isFetching &&
    review.isSuccess &&
    !review.isFetching &&
    client.getQueryState(key)?.isInvalidated !== true
      ? review.data
      : null;
  const changed = profile !== "current" || root !== "current" || target !== "current";
  const pending = save.isPending || reconfigurationPending;
  const requiresReconfiguration = baseline.isSuccess && !baseline.data.editable;
  const error =
    save.error ?? review.error ?? (review.isSuccess ? null : baseline.error) ?? profiles.error;
  const change = (setter: (value: string) => void, value: string) => {
    setter(value);
    save.reset();
    setReconfigured(false);
  };
  const retry = () => {
    save.reset();
    void client.invalidateQueries({ queryKey: ["session"] });
    void baseline.refetch();
    void review.refetch();
    void profiles.refetch();
  };
  return (
    <section
      aria-label={t("audiobookQualityAssignment.audiobookAcquisitionPolicy")}
      className="mt-5 min-w-0 border-y border-rule py-3"
    >
      <Button
        disabled={!detailReady || !actorId || pending}
        aria-expanded={opened}
        onClick={() => {
          setOpened(!opened);
          setProfile("current");
          setRoot("current");
          setTarget("current");
          save.reset();
          setReconfigured(false);
        }}
      >
        <UiIcon name="tune" />{t("audiobookQualityAssignment.audioAcquisitionPolicy")}</Button>
      {opened && (
        <div className="mt-3 min-w-0 space-y-3">
          <div className="grid min-w-0 gap-3 md:grid-cols-3">
            <label className="min-w-0 text-meta">{t("audiobookQualityAssignment.qualityProfile")}<SelectInput
                aria-label={t("audiobookQualityAssignment.audiobookQualityProfile")}
                value={profile}
                disabled={
                  !profiles.isSuccess || profiles.isFetching || pending || requiresReconfiguration
                }
                onChange={(event) => change(setProfile, event.target.value)}
              >
                <option value="current">{t("audiobookQualityAssignment.currentAssignment")}</option>
                <option value="default">{t("audiobookQualityAssignment.defaultProfile")}</option>
                {profiles.data?.profiles
                  .filter(
                    (entry) => entry.audioPolicy && !entry.audioPolicyInvalid && !entry.archivedAt
                  )
                  .map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
              </SelectInput>
            </label>
            <label className="min-w-0 text-meta">{t("audiobookQualityAssignment.libraryRoot")}<SelectInput
                aria-label={t("audiobookQualityAssignment.audiobookLibraryRoot")}
                value={root}
                disabled={
                  !review.isSuccess || review.isFetching || pending || requiresReconfiguration
                }
                onChange={(event) => change(setRoot, event.target.value)}
              >
                <option value="current">{t("audiobookQualityAssignment.currentAssignment")}</option>
                <option value="default">{t("audiobookQualityAssignment.defaultAudioRoot")}</option>
                {(review.data ?? baseline.data)?.rootOptions.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </SelectInput>
            </label>
            <label className="min-w-0 text-meta">{t("audiobookQualityAssignment.audioTarget")}<SelectInput
                aria-label={t("audiobookQualityAssignment.audiobookAudioTarget")}
                value={target}
                disabled={pending || requiresReconfiguration}
                onChange={(event) => change(setTarget, event.target.value)}
              >
                <option value="current">{t("audiobookQualityAssignment.currentAssignment")}</option>
                <option value="default">{t("audiobookQualityAssignment.profileTarget")}</option>
                {(["lossless", "lossy"] as const).flatMap((tier) =>
                  [
                    undefined,
                    ...(tier === "lossless"
                      ? ["flac", "alac", "ape"]
                      : ["aac", "mp3", "opus", "vorbis"]),
                  ].map((codec) => {
                    const value = JSON.stringify({ version: 1, tier, ...(codec ? { codec } : {}) });
                    return (
                      <option key={value} value={value}>
                        {tier === "lossless" ? t("audiobookQualityAssignment.lossless") : t("audiobookQualityAssignment.lossy")} /{" "}
                        {codec?.toUpperCase() ?? t("audiobookQualityAssignment.anyCodec")}
                      </option>
                    );
                  })
                )}
              </SelectInput>
            </label>
          </div>
          {(baseline.isFetching || review.isPending || review.isFetching) && (
            <p role="status">{t("audiobookQualityAssignment.loadingAudioPolicy")}</p>
          )}
          {error && (
            <div role="alert" className="break-words text-danger">
              {error.message}
              <Button disabled={pending} onClick={retry}>{t("audiobookQualityAssignment.retryPolicy")}</Button>
            </div>
          )}
          {settled && (
            <>
              <p className="break-words text-meta">
                {profiles.data?.profiles.find((entry) => entry.id === settled.resolvedProfileId)
                  ?.name ?? t("audiobookQualityAssignment.assignedProfile")}
                : {settled.audioPolicy.target.tier} /{" "}
                {settled.audioPolicy.target.codec?.toUpperCase() ?? t("audiobookQualityAssignment.anyCodec")}
              </p>
              <p className="break-all text-meta">{settled.libraryRoot}</p>
              <p className="text-meta">{t("audiobookQualityAssignment.bytes", { min: settled.audioPolicy.sizeBytes?.min != null ? formatBytes(settled.audioPolicy.sizeBytes.min) : t("residual.any_2b5055"), max: settled.audioPolicy.sizeBytes?.max != null ? formatBytes(settled.audioPolicy.sizeBytes.max) : t("residual.any_2b5055") })}
              </p>
              {settled.rootOptionsTruncated && (
                <p className="text-meta text-muted">{t("audiobookQualityAssignment.additionalLibraryRootsOmitted")}</p>
              )}
              {settled.reason && <p className="text-meta text-ink-2">{settled.reason}</p>}
              <div className="flex flex-wrap gap-2">
                <DirtyFormActions dirty={changed} revision={JSON.stringify([profile, root, target])} busy={pending} label={t("audiobookQualityAssignment.applyAudioSettings")} onCancel={() => { setProfile("current"); setRoot("current"); setTarget("current"); save.reset(); }} className="flex flex-wrap gap-2"><Button
                  variant="primary"
                  disabled={
                    !canEdit ||
                    !settled.editable ||
                    pending ||
                    !profiles.isSuccess ||
                    profiles.isFetching ||
                    !changed ||
                    Boolean(error)
                  }
                  onClick={() => save.mutate(settled)}
                >
                  <UiIcon name="save" />{t("audiobookQualityAssignment.applyAudioSettings")}</Button></DirtyFormActions>
                {!changed && (
                  <a
                    className="inline-flex min-h-11 items-center gap-1 text-meta text-accent underline"
                    href={`/explorer?resourceRef=${encodeURIComponent(`audiobook-edition:${editionId}`)}`}
                  >
                    <UiIcon name="search" />{t("audiobookQualityAssignment.reviewReleases")}</a>
                )}
                {!settled.editable &&
                  baseline.isSuccess &&
                  !baseline.isFetching &&
                  !baseline.data.editable && (
                    <AudiobookDesiredReconfiguration
                      key={`${editionId}:${baseline.data.revision}`}
                      editionId={editionId}
                      pristineReview={baseline.data}
                      session={session}
                      actorScope={actorScope}
                      allowed={canEdit && detailReady}
                      profiles={profiles.data?.profiles ?? []}
                      profilesReady={profiles.isSuccess && !profiles.isFetching}
                      onPending={setReconfigurationPending}
                      onSaved={async (persisted) => {
                        client.setQueryData([...prefix, "baseline"], persisted);
                        setProfile("current");
                        setRoot("current");
                        setTarget("current");
                        save.reset();
                        setReconfigured(true);
                        await client.invalidateQueries({ queryKey: prefix });
                        await client.invalidateQueries({ queryKey: ["audiobook", editionId] });
                      }}
                    />
                  )}
              </div>
            </>
          )}
          {save.isSuccess && <p role="status">{t("audiobookQualityAssignment.audioSettingsApplied")}</p>}
          {reconfigured && <p role="status">{t("audiobookQualityAssignment.audioWishesSaved")}</p>}
        </div>
      )}
    </section>
  );
}
