import type { LocalizedApplicationMessage } from "@mediarr/contracts/core";
import { successMessage } from "@mediarr/contracts/success-messages";

/** Typed application refusal codes only; diagnostics and unknown codes remain opaque. */
export const videoRootPolicyMessageKeys = {
  "VIDEO_ROOT_ACQUISITION_WORK_ACTIVE": "successMessage.videoRoot.ACQUISITION_WORK_ACTIVE",
  "VIDEO_ROOT_BATCH_ALREADY_MOVING": "successMessage.videoRoot.BATCH_ALREADY_MOVING",
  "VIDEO_ROOT_BATCH_CANCELLED": "successMessage.videoRoot.BATCH_CANCELLED",
  "VIDEO_ROOT_BATCH_CONTEXT_CHANGED": "successMessage.videoRoot.BATCH_CONTEXT_CHANGED",
  "VIDEO_ROOT_BATCH_INCOMPLETE": "successMessage.videoRoot.BATCH_INCOMPLETE",
  "VIDEO_ROOT_BATCH_REQUIRES_REVIEW": "successMessage.videoRoot.BATCH_REQUIRES_REVIEW",
  "VIDEO_ROOT_CONFIGURATION_CHANGED": "successMessage.videoRoot.CONFIGURATION_CHANGED",
  "VIDEO_ROOT_CONFIGURATION_REVIEW_LIMIT": "successMessage.videoRoot.CONFIGURATION_REVIEW_LIMIT",
  "VIDEO_ROOT_FILE_REVIEW_LIMIT": "successMessage.videoRoot.FILE_REVIEW_LIMIT",
  "VIDEO_ROOT_FILE_SET_CHANGED": "successMessage.videoRoot.FILE_SET_CHANGED",
  "VIDEO_ROOT_FILE_SET_INCOMPLETE": "successMessage.videoRoot.FILE_SET_INCOMPLETE",
  "VIDEO_ROOT_FILES_NOT_SETTLED": "successMessage.videoRoot.FILES_NOT_SETTLED",
  "VIDEO_ROOT_JOURNAL_REVIEW_LIMIT": "successMessage.videoRoot.JOURNAL_REVIEW_LIMIT",
  "VIDEO_ROOT_MOVE_PENDING": "successMessage.videoRoot.MOVE_PENDING",
  "VIDEO_ROOT_OVERRIDE_CONFLICT": "successMessage.videoRoot.OVERRIDE_CONFLICT",
  "VIDEO_ROOT_OVERRIDE_CORRUPT": "successMessage.videoRoot.OVERRIDE_CORRUPT",
  "VIDEO_ROOT_OVERRIDE_INVALID": "successMessage.videoRoot.OVERRIDE_INVALID",
  "VIDEO_ROOT_OVERRIDE_REQUIRES_SETUP": "successMessage.videoRoot.OVERRIDE_REQUIRES_SETUP",
  "VIDEO_ROOT_OVERRIDE_SLOT_REMOVED": "successMessage.videoRoot.OVERRIDE_SLOT_REMOVED",
  "VIDEO_ROOT_OVERRIDE_TARGET_MISMATCH": "successMessage.videoRoot.OVERRIDE_TARGET_MISMATCH",
  "VIDEO_ROOT_OVERRIDE_UNAVAILABLE": "successMessage.videoRoot.OVERRIDE_UNAVAILABLE",
  "VIDEO_ROOT_OWNER_UNAVAILABLE": "successMessage.videoRoot.OWNER_UNAVAILABLE",
  "VIDEO_ROOT_PROFILE_DOMAIN_MISMATCH": "successMessage.videoRoot.PROFILE_DOMAIN_MISMATCH",
  "VIDEO_ROOT_PROFILE_UNAVAILABLE": "successMessage.videoRoot.PROFILE_UNAVAILABLE",
  "VIDEO_ROOT_REPRESENTATION_REVIEW_LIMIT": "successMessage.videoRoot.REPRESENTATION_REVIEW_LIMIT",
  "VIDEO_ROOT_REPRESENTATIONS_CHANGED": "successMessage.videoRoot.REPRESENTATIONS_CHANGED",
  "VIDEO_ROOT_REVISION_EXHAUSTED": "successMessage.videoRoot.REVISION_EXHAUSTED",
  "VIDEO_ROOT_SECONDARY_OVERRIDE_REQUIRES_SPLIT": "successMessage.videoRoot.SECONDARY_OVERRIDE_REQUIRES_SPLIT",
  "VIDEO_ROOT_SLOT_UNAVAILABLE": "successMessage.videoRoot.SLOT_UNAVAILABLE"
} as const;
export type VideoRootPolicyReasonCode = keyof typeof videoRootPolicyMessageKeys;

export function videoRootPolicyMessage(code: string): LocalizedApplicationMessage | undefined {
  if (!Object.prototype.hasOwnProperty.call(videoRootPolicyMessageKeys, code)) return undefined;
  return successMessage(videoRootPolicyMessageKeys[code as VideoRootPolicyReasonCode]);
}
