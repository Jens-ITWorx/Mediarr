import { t } from "../i18n/messages.js";
import {
  musicRenditionOrganizationTargetSchema,
  musicRenditionOrganizationReviewSchema,
  musicRenditionOrganizationHistorySchema,
  musicRenditionOrganizationAckSchema,
  musicRenditionOrganizationConfirmSchema,
  musicRenditionOrganizationCancelAckSchema,
  type MusicRenditionOrganizationTarget,
  type MusicRenditionOrganizationReview,
} from "@mediarr/contracts";

export type OrganizationTarget = MusicRenditionOrganizationTarget;
const sameTarget = (a: OrganizationTarget, b: OrganizationTarget) =>
  JSON.stringify(musicRenditionOrganizationTargetSchema.parse(a)) ===
  JSON.stringify(musicRenditionOrganizationTargetSchema.parse(b));
export function organizationBase(target: OrganizationTarget) {
  const t = musicRenditionOrganizationTargetSchema.parse(target);
  return `/music/albums/${t.albumIdentityId}/representations/${t.representationId}/tracks/${t.trackId}`;
}
export function organizationReadPath(target: OrganizationTarget, kind: "review" | "history") {
  const t = musicRenditionOrganizationTargetSchema.parse(target);
  return `${organizationBase(t)}/organization-${kind}?${new URLSearchParams({ editionId: t.editionId, fileAssetId: t.fileAssetId })}`;
}
export function parseOrganizationReview(
  value: unknown,
  target: OrganizationTarget,
  actorId: string
) {
  const review = musicRenditionOrganizationReviewSchema.parse(value);
  if (review.actorUserId !== actorId || !sameTarget(review.target, target))
    throw new Error(t("residual.organization_review_is_not_current_3469bc"));
  return review;
}
export function parseOrganizationHistory(value: unknown, target: OrganizationTarget) {
  const history = musicRenditionOrganizationHistorySchema.parse(value);
  if (!sameTarget(history.target, target)) throw new Error(t("residual.organization_history_is_not_current_d0bd09"));
  return history;
}
export function parseOrganizationAck(value: unknown, target: OrganizationTarget, planId?: string) {
  const ack = musicRenditionOrganizationAckSchema.parse(value);
  if (!sameTarget(ack.target, target) || (planId !== undefined && ack.planId !== planId))
    throw new Error(t("residual.organization_acknowledgement_is_not_current_dbc5f8"));
  return ack;
}
export function parseOrganizationCancelAck(
  value: unknown,
  target: OrganizationTarget,
  planId: string
) {
  const ack = musicRenditionOrganizationCancelAckSchema.parse(value);
  if (!sameTarget(ack.target, target) || ack.planId !== planId)
    throw new Error(t("residual.organization_cancellation_acknowledgement_is_not_cur_338d3c"));
  return ack;
}
export function organizationConfirmBody(review: MusicRenditionOrganizationReview) {
  if (!review.reviewToken || review.status !== "ready" || !review.access.canOrganize)
    throw new Error(t("residual.current_organization_review_required_846a60"));
  return musicRenditionOrganizationConfirmSchema.parse({
    version: 1,
    editionId: review.target.editionId,
    fileAssetId: review.target.fileAssetId,
    reviewToken: review.reviewToken,
  });
}
