import { t } from "../i18n/messages.js";
import {
  musicRenameBatchAckSchema,
  musicRenameBatchReviewSchema,
  type MusicRenameBatchReview,
} from "@mediarr/contracts";
import type { RenameReviewRowSnapshot } from "./rename-actions.js";

export function musicRenameBatchReviewPath(
  resourceRef: string,
  fileAssetIds: string[],
  mode?: "organize",
  organizationRevision?: string
) {
  return `/library/music-rename-batch-review?${new URLSearchParams({ resourceRef, fileAssetIds: [...fileAssetIds].sort().join(","), ...(mode ? { mode } : {}), ...(organizationRevision ? { organizationRevision } : {}) })}`;
}
export function parseMusicRenameBatchReview(
  value: unknown,
  resourceRef: string,
  selected: RenameReviewRowSnapshot[],
  mode?: "organize",
  organizationRevision?: string
) {
  const review = musicRenameBatchReviewSchema.parse(value);
  if (
    review.resourceRef !== resourceRef ||
    review.mode !== mode ||
    review.organizationRevision !== organizationRevision ||
    review.rows.length !== selected.length ||
    new Set(selected.map((row) => row.fileAssetId)).size !== selected.length
  )
    throw new Error(t("residual.the_selected_files_changed_reload_and_review_again_788bc8"));
  for (const row of review.rows) {
    const expected = selected.find((item) => item.fileAssetId === row.fileAssetId);
    if (
      !expected ||
      expected.status !== "ready" ||
      expected.currentPath !== row.currentPath ||
      expected.proposedPath !== row.proposedPath
    )
      throw new Error(t("residual.a_selected_rename_changed_reload_and_review_again_68a61f"));
  }
  return review;
}
export function musicRenameBatchApplyPayload(review: MusicRenameBatchReview) {
  return {
    resourceRef: review.resourceRef,
    ...(review.mode ? { mode: review.mode } : {}),
    ...(review.organizationRevision ? { organizationRevision: review.organizationRevision } : {}),
    token: review.token,
    items: review.rows.map(({ fileAssetId, token }) => ({ fileAssetId, token })),
  };
}
export function parseMusicRenameBatchAck(value: unknown, review: MusicRenameBatchReview) {
  const ack = musicRenameBatchAckSchema.parse(value);
  if (
    ack.resourceRef !== review.resourceRef ||
    ack.mode !== review.mode ||
    ack.organizationRevision !== review.organizationRevision ||
    ack.token !== review.token ||
    ack.operations.length !== review.rows.length ||
    new Set(ack.operations.map((row) => row.jobId)).size !== ack.operations.length
  )
    throw new Error(t("residual.unverified_batch_acknowledgement_reload_operations_b_fd8349"));
  for (const operation of ack.operations) {
    const row = review.rows.find((item) => item.fileAssetId === operation.fileAssetId);
    if (!row || operation.planId !== `rename-${row.token}`)
      throw new Error(t("residual.unverified_batch_acknowledgement_reload_operations_b_fd8349"));
  }
  return ack;
}
