import {
  creatorFollowIdentitySchema,
  creatorFollowPreviewSchema,
  creatorFollowAckSchema,
  type CreatorFollowPreview,
  type CreatorFollowAck,
  type CreatorFollowSelection,
} from "@mediarr/contracts/requests/creator-follow";

export type CreatorFollowReview = CreatorFollowPreview;
export function readCreatorFollowReview(value: unknown): CreatorFollowReview | null {
  const parsed = creatorFollowPreviewSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
export function isCreatorFollowSaved(value: unknown): value is CreatorFollowAck {
  return creatorFollowAckSchema.safeParse(value).success;
}
export function creatorFollowReviewCurrent(
  review: CreatorFollowReview,
  selection: CreatorFollowSelection,
  now = Date.now()
): boolean {
  // The server may resolve a null video default to its exact reviewed setup. Compare the
  // identity and requested choices; subsequent writes always submit the resolved selection.
  const identity = creatorFollowIdentitySchema.safeParse(selection.identity);
  if (
    !identity.success ||
    JSON.stringify(identity.data) !== JSON.stringify(review.selection.identity)
  )
    return false;
  if (
    selection.representationProfileId !== null &&
    selection.representationProfileId !== review.selection.representationProfileId
  )
    return false;
  if (
    JSON.stringify(selection.formats ?? null) !== JSON.stringify(review.selection.formats ?? null)
  )
    return false;
  const expires = Date.parse(review.expiresAt);
  return Number.isFinite(expires) && expires > now && expires <= now + 15 * 60_000 + 5000;
}
