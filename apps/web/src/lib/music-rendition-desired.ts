import { t } from "../i18n/messages.js";
import {
  AudioRenditionTargetSchema,
  MusicRenditionDesiredAssignmentSnapshotSchema,
  musicRenditionAcquisitionTargetSchema,
  musicRenditionDesiredAcquisitionConfirmSchema,
  musicRenditionDesiredAcquisitionQueuedSchema,
  musicRenditionDesiredAcquisitionReviewSchema,
  musicRenditionDesiredSettingsReviewSchema,
  musicRenditionDesiredSettingsWriteSchema,
  type AudioRenditionTarget,
  type MusicRenditionDesiredAcquisitionConfirm,
  type MusicRenditionDesiredAcquisitionQueued,
  type MusicRenditionDesiredAcquisitionReview,
  type MusicRenditionDesiredAssignmentSnapshot,
  type MusicRenditionDesiredSettingsReview,
  type MusicRenditionDesiredSettingsWrite,
} from "@mediarr/contracts";
import { z } from "zod";

const uuid = z.string().uuid();
export type MusicRenditionDesiredContext = {
  albumId: string;
  editionId: string;
  representationId: string;
  actorUserId: string;
};
export type MusicRenditionDesiredSelection = {
  profileId?: string;
  rootFolderId?: string;
  audioTarget?: AudioRenditionTarget;
};

/** Technical goals an operator can pick; each must satisfy the shared tier/codec contract. */
export const MUSIC_DESIRED_AUDIO_GOALS: readonly { label: string; value: AudioRenditionTarget }[] =
  [
    { get label() { return t("residual.lossless_any_codec_32b1d2"); }, value: { version: 1, tier: "lossless" } },
    { get label() { return t("residual.lossless_flac_1bddab"); }, value: { version: 1, tier: "lossless", codec: "flac" } },
    { get label() { return t("residual.lossy_any_codec_488e9d"); }, value: { version: 1, tier: "lossy" } },
    { get label() { return t("residual.lossy_mp3_c4c165"); }, value: { version: 1, tier: "lossy", codec: "mp3" } },
    { get label() { return t("residual.lossy_aac_6c791b"); }, value: { version: 1, tier: "lossy", codec: "aac" } },
    { get label() { return t("residual.lossy_opus_a0bc7e"); }, value: { version: 1, tier: "lossy", codec: "opus" } },
  ].map((goal) => ({ ...goal, value: AudioRenditionTargetSchema.parse(goal.value) }));

export function musicDesiredAudioGoalKey(goal: AudioRenditionTarget): string {
  return `${goal.tier}:${goal.codec ?? ""}`;
}

function base(albumId: string, representationId: string) {
  if (!uuid.safeParse(albumId).success || !uuid.safeParse(representationId).success)
    throw new Error(t("residual.invalid_desired_music_target_e8662b"));
  return `/music/albums/${albumId}/representations/${representationId}`;
}

export function musicRenditionDesiredSettingsPath(
  albumId: string,
  representationId: string,
  editionId: string,
  selection: MusicRenditionDesiredSelection = {}
): string {
  const query = new URLSearchParams({ editionId: uuid.parse(editionId) });
  if (selection.profileId) query.set("profileId", uuid.parse(selection.profileId));
  if (selection.rootFolderId) query.set("rootFolderId", uuid.parse(selection.rootFolderId));
  if (selection.audioTarget)
    query.set(
      "audioTarget",
      JSON.stringify(AudioRenditionTargetSchema.parse(selection.audioTarget))
    );
  return `${base(albumId, representationId)}/desired-settings?${query}`;
}

export function musicRenditionDesiredSettingsSavePath(albumId: string, representationId: string) {
  return `${base(albumId, representationId)}/desired-settings`;
}

export function musicRenditionDesiredAcquisitionReviewPath(
  albumId: string,
  representationId: string,
  editionId: string
): string {
  const query = new URLSearchParams({ editionId: uuid.parse(editionId) });
  return `${base(albumId, representationId)}/desired-acquisition-review?${query}`;
}

export function musicRenditionDesiredAcquirePath(albumId: string, representationId: string) {
  return `${base(albumId, representationId)}/desired-acquire`;
}

function sameTarget(
  target: { albumIdentityId: string; editionId: string; representationId: string },
  context: Omit<MusicRenditionDesiredContext, "actorUserId">
) {
  const expected = musicRenditionAcquisitionTargetSchema.safeParse({
    albumIdentityId: context.albumId,
    editionId: context.editionId,
    representationId: context.representationId,
  });
  return (
    expected.success &&
    target.albumIdentityId === expected.data.albumIdentityId &&
    target.editionId === expected.data.editionId &&
    target.representationId === expected.data.representationId
  );
}

export function parseMusicRenditionDesiredSettingsReview(
  value: unknown,
  context: MusicRenditionDesiredContext
): MusicRenditionDesiredSettingsReview {
  const parsed = musicRenditionDesiredSettingsReviewSchema.safeParse(value);
  if (
    !parsed.success ||
    !uuid.safeParse(context.actorUserId).success ||
    parsed.data.actorUserId !== context.actorUserId ||
    !sameTarget(parsed.data.target, context)
  )
    throw new Error(t("residual.desired_music_settings_could_not_be_verified_c70e66"));
  return parsed.data;
}

export function parseMusicRenditionDesiredSnapshot(
  value: unknown,
  context: Omit<MusicRenditionDesiredContext, "actorUserId">
): MusicRenditionDesiredAssignmentSnapshot {
  const parsed = MusicRenditionDesiredAssignmentSnapshotSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.source !== "desired" ||
    !sameTarget(parsed.data.target, context)
  )
    throw new Error(t("residual.saved_desired_music_settings_could_not_be_verified_c3070e"));
  return parsed.data;
}

export function musicRenditionDesiredSettingsWriteBody(
  review: MusicRenditionDesiredSettingsReview
): MusicRenditionDesiredSettingsWrite {
  return musicRenditionDesiredSettingsWriteSchema.parse({
    version: 1,
    editionId: review.target.editionId,
    assignment: review.assignment,
    expectedRevision: review.snapshot.revision,
    expectedCandidateRevision: review.candidateRevision,
    reviewToken: review.reviewToken,
  });
}

export function parseMusicRenditionDesiredAcquisitionReview(
  value: unknown,
  context: MusicRenditionDesiredContext
): MusicRenditionDesiredAcquisitionReview {
  const parsed = musicRenditionDesiredAcquisitionReviewSchema.safeParse(value);
  if (
    !parsed.success ||
    !uuid.safeParse(context.actorUserId).success ||
    parsed.data.actorUserId !== context.actorUserId ||
    !sameTarget(parsed.data.target, context)
  )
    throw new Error(t("residual.desired_music_acquisition_review_could_not_be_verifi_15a317"));
  return parsed.data;
}

export function musicRenditionDesiredAcquireBody(
  review: MusicRenditionDesiredAcquisitionReview
): MusicRenditionDesiredAcquisitionConfirm {
  if (!review.access.canAcquire || !review.track || !review.desiredRevision)
    throw new Error(t("residual.desired_music_acquisition_is_not_available_1c0019"));
  return musicRenditionDesiredAcquisitionConfirmSchema.parse({
    version: 1,
    editionId: review.target.editionId,
    trackId: review.track.id,
    expectedPreparedRevision: review.preparedRevision,
    expectedDesiredRevision: review.desiredRevision,
    reviewToken: review.reviewToken,
  });
}

export function parseMusicRenditionDesiredAcquisitionAck(
  value: unknown,
  review: MusicRenditionDesiredAcquisitionReview
): MusicRenditionDesiredAcquisitionQueued {
  const parsed = musicRenditionDesiredAcquisitionQueuedSchema.safeParse(value);
  if (
    !parsed.success ||
    !review.track ||
    parsed.data.trackId !== review.track.id ||
    JSON.stringify(parsed.data.target) !== JSON.stringify(review.target)
  )
    throw new Error(t("residual.desired_music_acquisition_acknowledgement_could_not__a942a0"));
  return parsed.data;
}

export function musicRenditionDesiredReviewsMatch<T>(current: T, saved: T): boolean {
  return JSON.stringify(current) === JSON.stringify(saved);
}
