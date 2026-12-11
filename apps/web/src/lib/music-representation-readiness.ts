import { t } from "../i18n/messages.js";
import { musicRepresentationReadinessSchema } from "@mediarr/contracts";
import type { AudioRenditionTarget, MusicRepresentationReadiness } from "@mediarr/contracts";
import { z } from "zod";

export function musicRepresentationReadinessPath(albumId: string): string {
  if (!z.string().uuid().safeParse(albumId).success) throw new Error(t("residual.invalid_album_identity_811da9"));
  return `/music/albums/${albumId}/representations/readiness`;
}

export function parseMusicRepresentationReadiness(
  value: unknown,
  albumId: string
): MusicRepresentationReadiness {
  const parsed = musicRepresentationReadinessSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.albumId !== albumId ||
    new Set(parsed.data.slots.map((slot) => slot.id)).size !== parsed.data.slots.length
  )
    throw new Error(t("musicRepresentationReadiness.representationReadinessCouldNotBe"));
  return parsed.data;
}

export function musicRepresentationStatus(status: MusicRepresentationReadiness["status"]): string {
  return { prepared: t("residual.prepared_37932e"), unconfigured: t("metadataProvidersPanel.notConfigured"), needs_review: t("studioPage.reviewRequired") }[
    status
  ];
}

type Reason =
  MusicRepresentationReadiness["reason"] | MusicRepresentationReadiness["slots"][number]["reason"];
export function musicRepresentationReason(reason: Reason): string {
  return {
    consumers_pending: t("residual.command_review_required_faf9ee"),
    configuration_invalid: t("residual.representation_configuration_could_not_be_verified_997094"),
    edition_unavailable: t("residual.the_selected_edition_could_not_be_verified_69ed38"),
    policy_invalid: t("residual.the_effective_music_quality_policy_could_not_be_veri_78b047"),
    limit_exceeded: t("residual.representation_configuration_exceeds_the_64_slot_lim_cf44a1"),
    policy_conflict: t("residual.the_representation_target_conflicts_with_the_effecti_79550d"),
    edition_changed: t("residual.the_selected_edition_differs_from_the_prepared_repre_3d969a"),
  }[reason];
}

export function musicRepresentationTarget(target: AudioRenditionTarget | null): string {
  if (!target) return t("seriesPage.unknown");
  return `${target.tier === "lossless" ? t("musicRepresentationReadiness.lossless") : t("musicRepresentationReadiness.lossy")}${target.codec ? ` / ${target.codec.toUpperCase()}` : t("residual.any_codec_a0c2e7")}`;
}

export function musicRepresentationPolicySource(
  source: NonNullable<
    MusicRepresentationReadiness["slots"][number]["quality"]
  >["minFormatTier"]["source"]
): string {
  return {
    default: t("settings.profiles.default"),
    global: t("importListsPage.global"),
    domain: t("existingLibraryPanel.music"),
    library: t("musicRepresentationReadiness.root"),
    source: t("musicLibraryPage.artist"),
    entity: t("musicLibraryPage.album"),
    edition: t("bookDetailPage.edition2"),
    representation: t("explorerPage.representation"),
  }[source];
}

export function musicRepresentationJobStatus(
  job: NonNullable<MusicRepresentationReadiness["slots"][number]["latestJob"]>
): string {
  if (job.status === "succeeded" && job.outcome)
    return {
      fulfilled: t("residual.completed_22a970"),
      partial: t("residual.partially_fulfilled_ba5192"),
      "no-winner": t("residual.no_matching_candidate_8618d4"),
      degraded: t("downloadAdoptionPanel.unavailable"),
      unconfigured: t("metadataProvidersPanel.notConfigured"),
      failed: t("downloadAdoptionBatch.failed"),
      blocked: t("studioPage.reviewRequired"),
      suppressed: t("residual.suppressed_435c78"),
    }[job.outcome];
  return {
    queued: t("verifiedMusicAddProgress.queued"),
    running: t("residual.acquiring_70d236"),
    cancelling: t("residual.cancelling_20d55e"),
    succeeded: t("studioPage.reviewRequired"),
    failed: t("downloadAdoptionBatch.failed"),
    cancelled: t("verifiedMusicAddProgress.cancelled"),
    needs_review: t("studioPage.reviewRequired"),
  }[job.status];
}
