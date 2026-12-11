import { t } from "../i18n/messages.js";
import { z } from "zod";
import {
  musicRenditionSlotReplaceSchema,
  musicRenditionSlotReviewSchema,
  type MusicRenditionSlotReplace,
  type MusicRenditionSlotReview,
  type MusicRenditionSlotTrack,
} from "@mediarr/contracts";

/** Ledger #279: per rendition slot track files, quality verdicts and reviewed replacement. */
export function musicRenditionSlotPath(albumId: string, representationId: string): string {
  if (
    !z.string().uuid().safeParse(albumId).success ||
    !z.string().uuid().safeParse(representationId).success
  )
    throw new Error(t("residual.invalid_rendition_slot_scope_cb6cab"));
  return `/music/albums/${albumId}/representations/${representationId}/slot`;
}

export function parseMusicRenditionSlot(
  value: unknown,
  albumId: string,
  representationId: string
): MusicRenditionSlotReview {
  const parsed = musicRenditionSlotReviewSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.albumId !== albumId ||
    parsed.data.representationId !== representationId
  )
    throw new Error(t("residual.rendition_slot_evidence_could_not_be_verified_82421a"));
  return parsed.data;
}

export const qualityLabels: Record<
  NonNullable<MusicRenditionSlotTrack["quality"]>["status"],
  string
> = {
  get meets() { return t("residual.meets_goal_3761f3"); },
  get upgrade_wanted() { return t("musicRenditionSlot.upgradeWanted"); },
  get off_target() { return t("residual.off_target_c9de6d"); },
  get unknown() { return t("residual.quality_unknown_0fe7cd"); },
};

export function describeSlotGoal(review: MusicRenditionSlotReview): string {
  const target = review.audioTarget;
  if (!target) return t("residual.no_valid_audio_target_8b1f34");
  const parts = [target.tier === "lossless" ? t("musicRepresentationReadiness.lossless") : t("musicRepresentationReadiness.lossy")];
  if (target.codec) parts.push(target.codec.toUpperCase());
  const cutoff = review.upgradeCutoff;
  if (cutoff?.minBitsPerSample) parts.push(`≥ ${cutoff.minBitsPerSample}-bit`);
  if (cutoff?.minSampleRateHz) parts.push(`≥ ${cutoff.minSampleRateHz / 1000} kHz`);
  if (cutoff?.minBitrateKbps) parts.push(`≥ ${cutoff.minBitrateKbps} kbps`);
  return parts.join(" · ");
}

export function describeTechnical(track: MusicRenditionSlotTrack): string | null {
  const technical = track.file?.technical;
  if (!technical) return null;
  const parts = [technical.codec.toUpperCase()];
  if (technical.bitsPerSample) parts.push(`${technical.bitsPerSample}-bit`);
  if (technical.sampleRate) parts.push(`${technical.sampleRate / 1000} kHz`);
  if (technical.bitrate) parts.push(`${Math.round(technical.bitrate / 1000)} kbps`);
  return parts.join(" · ");
}

/** Tracks the operator may select: a registered file with a current removal revision. */
export function replaceableTracks(review: MusicRenditionSlotReview): MusicRenditionSlotTrack[] {
  return review.tracks.filter(
    (track) => track.state === "registered" && !!track.file?.revision
  );
}

export function upgradeTracks(review: MusicRenditionSlotReview): MusicRenditionSlotTrack[] {
  return replaceableTracks(review).filter((track) => track.quality?.status === "upgrade_wanted");
}

/** The exact reviewed revisions of the selected tracks; refuses a selection that went stale. */
export function replaceBody(
  review: MusicRenditionSlotReview,
  trackIds: readonly string[],
  purpose: MusicRenditionSlotReplace["purpose"]
): MusicRenditionSlotReplace {
  const allowed = new Map(
    (purpose === "upgrade" ? upgradeTracks(review) : replaceableTracks(review)).map((track) => [
      track.trackId,
      track,
    ])
  );
  const files = trackIds.map((trackId) => {
    const track = allowed.get(trackId);
    if (!track?.file?.revision) throw new Error(t("residual.the_selection_changed_refresh_the_slot_cf2a2a"));
    return { trackId, fileId: track.file.id, expectedRevision: track.file.revision };
  });
  return musicRenditionSlotReplaceSchema.parse({ purpose, files });
}
