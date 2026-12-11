import { applicationDisplayMessage } from "../i18n/application-message.js";
import { t } from "../i18n/messages.js";
import {
  API_V1,
  AudiobookDesiredGenerationReviewSchema,
  AudiobookDesiredGenerationQueuedSchema,
  AudiobookM4bBitrateSchema,
  sessionResponseSchema,
  type AudiobookDesiredGenerationReview,
} from "@mediarr/contracts";
import { z } from "zod";

export function audiobookGenerationActor(value: unknown): string {
  const session = sessionResponseSchema.parse(value);
  if (
    session.user.role !== "admin" ||
    session.mfaEnrollmentRequired ||
    Date.parse(session.expiresAt) <= Date.now()
  )
    throw new Error(t("residual.current_administrator_access_is_required_4a7e52"));
  return JSON.stringify([
    session.user.id,
    session.user.role,
    session.expiresAt,
    session.mfaRequired,
    session.mfaVerifiedAt,
    session.stepUpExpiresAt,
    session.mfaPolicy,
  ]);
}

async function read(endpoint: string) {
  const response = await fetch(`${API_V1}${endpoint}`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (response.status !== 200)
    throw new Error(t("residual.current_generation_state_is_unavailable_review_again_b300f2"));
  return response.json() as Promise<unknown>;
}
async function authority(actor: string, assertCurrent: () => void) {
  assertCurrent();
  if (audiobookGenerationActor(await read("/auth/session")) !== actor)
    throw new Error(t("residual.the_session_changed_review_again_d0aac6"));
  assertCurrent();
  z.object({ observe: z.literal(false) }).parse(await read("/operations/observe"));
  assertCurrent();
}
const params = z.strictObject({
  editionId: z.string().uuid(),
  representationId: z.string().uuid(),
});
const endpoint = (editionId: string, representationId: string) => {
  params.parse({ editionId, representationId });
  return `/audiobooks/${editionId}/representations/${representationId}`;
};
function currentReview(
  value: unknown,
  editionId: string,
  representationId: string,
  bitrate: string
) {
  const review = AudiobookDesiredGenerationReviewSchema.parse(value);
  if (
    review.editionId !== editionId ||
    review.representationId !== representationId ||
    (review.mode === "desired" && review.bitrate !== bitrate)
  )
    throw new Error(t("residual.the_generation_identity_changed_review_again_d71c05"));
  return review;
}
function unexpired(review: AudiobookDesiredGenerationReview) {
  if (
    review.mode === "desired" &&
    (!review.canGenerate ||
      Date.parse(review.expiresAt) <= Date.now() ||
      Date.parse(review.expiresAt) - Date.now() > 180_000)
  )
    throw new Error(
      (review.mode === "desired" && review.reason && applicationDisplayMessage(review.reason, review.reasonMessage)) ||
        t("residual.the_generation_review_expired_or_is_unavailable_52a559")
    );
}

export async function reviewAudiobookGeneration(
  editionId: string,
  representationId: string,
  bitrate: string,
  actor: string,
  assertCurrent: () => void
) {
  AudiobookM4bBitrateSchema.parse(bitrate);
  await authority(actor, assertCurrent);
  const review = currentReview(
    await read(`${endpoint(editionId, representationId)}/m4b-review?bitrate=${bitrate}`),
    editionId,
    representationId,
    bitrate
  );
  await authority(actor, assertCurrent);
  return review;
}

/** An unknown response never causes an automatic replay or a fallback to the legacy route. */
export async function queueAudiobookGeneration(
  value: unknown,
  bitrate: string,
  actor: string,
  assertCurrent: () => void,
  onSent: () => void
): Promise<{ jobId: string }> {
  AudiobookM4bBitrateSchema.parse(bitrate);
  const review = AudiobookDesiredGenerationReviewSchema.parse(value);
  const base = endpoint(review.editionId, review.representationId);
  unexpired(review);
  await authority(actor, assertCurrent);
  const current = await reviewAudiobookGeneration(
    review.editionId,
    review.representationId,
    bitrate,
    actor,
    assertCurrent
  );
  const comparable = (item: AudiobookDesiredGenerationReview) =>
    JSON.stringify(
      item.mode === "desired" ? { ...item, reviewToken: null, expiresAt: null } : item
    );
  if (comparable(current) !== comparable(review))
    throw new Error(t("residual.the_source_or_desired_target_changed_review_again_fe2b79"));
  unexpired(review);
  await authority(actor, assertCurrent);
  onSent();
  const response = await fetch(
    `${API_V1}${base}/${review.mode === "desired" ? "desired-m4b" : "m4b"}`,
    {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        review.mode === "desired"
          ? {
              bitrate,
              expectedReviewRevision: review.reviewRevision,
              reviewToken: review.reviewToken,
              expiresAt: review.expiresAt,
            }
          : { recycleSources: false, bitrate }
      ),
    }
  );
  assertCurrent();
  if (response.status !== 202)
    throw new Error(t("residual.generation_was_not_confirmed_check_jobs_before_anoth_a4de0f"));
  const body: unknown = await response.json();
  assertCurrent();
  if (review.mode === "desired") {
    const ack = AudiobookDesiredGenerationQueuedSchema.parse(body);
    if (
      ack.editionId !== review.editionId ||
      ack.representationId !== review.representationId ||
      ack.desiredRevision !== review.desiredRevision ||
      ack.reviewRevision !== review.reviewRevision
    )
      throw new Error(t("residual.the_queued_generation_could_not_be_verified_check_jo_69fa01"));
    return { jobId: ack.jobId };
  }
  const ack = z.strictObject({ queued: z.literal(true), jobId: z.string().uuid() }).parse(body);
  return { jobId: ack.jobId };
}
