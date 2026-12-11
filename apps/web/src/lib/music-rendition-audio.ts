import { t } from "../i18n/messages.js";
import {
  musicRenditionOrganizationTargetSchema,
  musicRenditionAudioReviewSchema,
  musicRenditionAudioAnalyzeSchema,
  musicRenditionAudioAnalyzeAckSchema,
  type MusicRenditionOrganizationTarget,
} from "@mediarr/contracts";
import { compareMusicTags } from "./music-track-files.js";

export type AudioTarget = MusicRenditionOrganizationTarget;
export type AudioReview = ReturnType<typeof parseAudioReview>;
const sameTarget = (a: AudioTarget, b: AudioTarget) =>
  JSON.stringify(musicRenditionOrganizationTargetSchema.parse(a)) ===
  JSON.stringify(musicRenditionOrganizationTargetSchema.parse(b));

export function audioBase(target: AudioTarget) {
  const t = musicRenditionOrganizationTargetSchema.parse(target);
  return `/music/albums/${t.albumIdentityId}/representations/${t.representationId}/tracks/${t.trackId}`;
}
export function audioReviewPath(target: AudioTarget) {
  const t = musicRenditionOrganizationTargetSchema.parse(target);
  return `${audioBase(t)}/audio-review?${new URLSearchParams({ editionId: t.editionId, fileAssetId: t.fileAssetId })}`;
}
export function parseAudioReview(value: unknown, target: AudioTarget, actorId: string) {
  const review = musicRenditionAudioReviewSchema.parse(value);
  if (
    review.actorUserId !== actorId ||
    !sameTarget(review.target, target) ||
    review.file.id !== target.fileAssetId
  )
    throw new Error(t("residual.audio_review_is_not_current_6ff5ca"));
  return review;
}
export function parseAudioAck(value: unknown, target: AudioTarget) {
  const ack = musicRenditionAudioAnalyzeAckSchema.parse(value);
  if (!sameTarget(ack.target, target)) throw new Error(t("residual.audio_acknowledgement_is_not_current_3c341a"));
  return ack;
}
export function compareRenditionAudioTags(review: AudioReview) {
  const tags = review.file.evidenceStatus === "recorded" ? review.file.inspection?.tags : null;
  return compareMusicTags(
    review.catalog,
    tags ?? {
      title: null,
      artist: null,
      albumArtist: null,
      album: null,
      date: null,
      discNumber: null,
      trackNumber: null,
      trackTotal: null,
    },
    undefined,
    review.artistCredits
  ).filter((row) => row.label !== "Date");
}
export function audioAnalyzeBody(review: AudioReview, actorId: string) {
  const current = parseAudioReview(review, review.target, actorId);
  if (!current.file.access.canAnalyze || current.file.missing || !current.file.revision)
    throw new Error(t("residual.a_current_audio_review_is_required_483db3"));
  return musicRenditionAudioAnalyzeSchema.parse({
    version: 1,
    editionId: current.target.editionId,
    fileAssetId: current.target.fileAssetId,
    expectedActorUserId: actorId,
    expectedRevision: current.file.revision,
  });
}

export type AudioTicket = Readonly<{
  scope: string;
  generation: number;
  connectivity: number;
  actorId: string;
  key: string;
  review: AudioReview;
}>;
export type AudioLiveContext = {
  scope: string;
  generation: number;
  connectivity: number;
  alive: boolean;
  actorId: string | null;
  role: string | null;
  parentCurrent: boolean;
  sessionError: boolean;
};
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
export function createAudioTicket(ticket: AudioTicket): AudioTicket {
  return freeze(structuredClone(ticket));
}
export function audioTicketIsCurrent(
  ticket: AudioTicket,
  live: AudioLiveContext,
  online: boolean,
  confirmation: string | null
) {
  return (
    online &&
    live.alive &&
    live.parentCurrent &&
    !live.sessionError &&
    live.role === "admin" &&
    live.actorId === ticket.actorId &&
    live.scope === ticket.scope &&
    live.generation === ticket.generation &&
    live.connectivity === ticket.connectivity &&
    confirmation === ticket.key
  );
}
