import { t } from "../i18n/messages.js";
import { z } from "zod";

const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/.test(value));
const filename = text(1024).refine(
  (value) => !/[\\/:]/.test(value) && value !== "." && value !== ".."
);
const reviewSchema = z
  .object({
    transferId: uuid,
    planId: uuid,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    eligible: z.literal(true),
    trackTitle: text(4096).nullable(),
    fileName: filename,
    sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    strategy: z.enum(["hardlink", "reflink", "copy", "move"]),
    transferState: z.literal("needs_review"),
  })
  .strict();
export type MusicContinuationReview = z.infer<typeof reviewSchema>;
const acknowledgementSchema = z
  .object({
    transferId: uuid,
    planId: uuid,
    jobId: uuid,
    status: z.literal("queued"),
  })
  .strict();
export type MusicContinuationAcknowledgement = z.infer<typeof acknowledgementSchema>;

export function musicContinuationPath(
  transferId: string,
  planId: string,
  action: "continuation-review" | "continue"
) {
  if (
    !uuid.safeParse(transferId).success ||
    !uuid.safeParse(planId).success ||
    !["continuation-review", "continue"].includes(action)
  )
    throw new Error(t("residual.invalid_music_continuation_context_0dcab8"));
  return `/music/transfers/${transferId}/import-fulfillments/${planId}/${action}`;
}

export function parseMusicContinuationReview(
  value: unknown,
  transferId: string,
  planId: string
): MusicContinuationReview {
  const result = reviewSchema.safeParse(value);
  if (!result.success || result.data.transferId !== transferId || result.data.planId !== planId)
    throw new Error(t("residual.continuation_review_could_not_be_verified_772245"));
  return result.data;
}

export function musicContinuationPayload(
  review: MusicContinuationReview,
  fresh: MusicContinuationReview,
  confirmed: boolean,
  allowed: boolean
) {
  const original = parseMusicContinuationReview(review, review.transferId, review.planId);
  const current = parseMusicContinuationReview(fresh, review.transferId, review.planId);
  if (!confirmed || !allowed || JSON.stringify(original) !== JSON.stringify(current))
    throw new Error(t("residual.continuation_evidence_or_access_changed_review_the_c_6f2c42"));
  return { expectedRevision: original.revision };
}

export function parseMusicContinuationAcknowledgement(
  value: unknown,
  review: MusicContinuationReview
): MusicContinuationAcknowledgement {
  const result = acknowledgementSchema.safeParse(value);
  if (
    !result.success ||
    result.data.transferId !== review.transferId ||
    result.data.planId !== review.planId
  )
    throw new Error(t("residual.continuation_acknowledgement_could_not_be_verified_64d885"));
  return result.data;
}

export function musicContinuationEffect(strategy: MusicContinuationReview["strategy"]): string {
  return {
    move: t("residual.move_this_file_to_the_library_the_source_file_will_b_756ec6"),
    copy: t("residual.copy_this_file_to_the_library_the_source_file_will_r_d5b39c"),
    hardlink: t("residual.create_a_hard_link_in_the_library_the_source_file_wi_cb1742"),
    reflink: t("residual.create_a_reflink_copy_in_the_library_the_source_file_6f0cbe"),
  }[strategy];
}

export function musicContinuationFailure(status?: number): string {
  if (status === 401) return t("residual.your_session_expired_sign_in_again_before_reviewing__cfcff6");
  if (status === 403) return t("residual.continuation_is_not_permitted_by_your_current_accoun_ae4246");
  if (status === 409)
    return t("residual.this_plan_cannot_continue_from_its_current_evidence__8cc212");
  if (status === 503)
    return t("residual.continuation_is_currently_unavailable_refresh_before_6885bc");
  return t("residual.continuation_was_not_confirmed_refresh_the_records_b_bb6bee");
}
