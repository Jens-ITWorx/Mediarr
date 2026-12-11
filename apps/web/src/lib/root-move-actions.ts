import {
  canReviewRenameRow,
  isRenameReviewCurrent,
  type RenameOperation,
  type RenameReviewResult,
  type RenameReviewRowSnapshot,
} from "./rename-actions.js";
import type { RootMoveTransfer } from "@mediarr/contracts/list-responses";
import type { RootOverrideAction, VideoRootPolicyView } from "@mediarr/contracts/video-root-policy";

/**
 * G8 item-level root-folder move: realign a Movie/Series with the root folder its representation
 * profile names. One reviewed rename plan per file, admitted all-or-nothing for the item.
 */
export interface RootFolderOption {
  id: string;
  domain: string;
  path: string;
  label: string;
}

export interface RootMovePreviewRow extends RenameReviewRowSnapshot {
  warnings: string[];
  companions?: { currentPath: string; proposedPath: string | null; status: string }[];
  companionsTruncated?: boolean;
}

export interface RootMovePreview {
  resourceRef: string;
  previewOnly: true;
  totalFiles: number;
  truncated: boolean;
  targetRoot: { id: string; label: string; path: string };
  rows: RootMovePreviewRow[];
  transfer?: RootMoveTransfer;
  override?: RootOverrideAction;
  policyOnly?: boolean;
  destinationReview?: string;
}

export interface RootMoveReview extends RenameReviewResult {
  targetRootFolderId: string;
  override?: RootOverrideAction;
}

export interface RootMoveOperation extends RenameOperation {
  rootMove?: { targetRootFolderId: string; targetRootPath: string };
}

export interface RootMoveApplyResult {
  queued: { fileAssetId: string; planId: string; jobId: string }[];
  policyOnly?: boolean;
}

const query = (resourceRef: string, targetRootFolderId: string, override?: RootOverrideAction) =>
  `resourceRef=${encodeURIComponent(resourceRef)}&targetRootFolderId=${encodeURIComponent(targetRootFolderId)}` +
  (override ? `&override=${encodeURIComponent(JSON.stringify(publicRootOverride(override)))}` : "");

export function rootMovePreviewPath(resourceRef: string, targetRootFolderId: string, override?: RootOverrideAction, prepareEmpty = false): string {
  return `/library/${prepareEmpty ? "empty-movie-root" : "root-move-preview"}?${query(resourceRef, targetRootFolderId, override)}`;
}

export function rootMoveReviewPath(
  resourceRef: string,
  targetRootFolderId: string,
  fileAssetId: string,
  override?: RootOverrideAction
): string {
  return `/library/root-move-review?${query(resourceRef, targetRootFolderId, override)}&fileAssetId=${encodeURIComponent(fileAssetId)}`;
}

/** Rows that may be reviewed for a move: ready, complete, and actually changing path. */
export function movableRootMoveRows(preview: RootMovePreview | null | undefined) {
  if (!preview) return [];
  return preview.rows.filter((row) => canReviewRenameRow(preview.truncated, row));
}

export function isRootMoveReviewCurrent(
  review: RootMoveReview,
  resourceRef: string,
  targetRootFolderId: string,
  row: RenameReviewRowSnapshot,
  override?: RootOverrideAction
): boolean {
  return (
    Boolean(review) &&
    review.targetRootFolderId === targetRootFolderId &&
    sameRootOverride(review.override, override) &&
    isRenameReviewCurrent(review, resourceRef, row.fileAssetId, row)
  );
}

export function buildRootMoveApplyPayload(
  resourceRef: string,
  targetRootFolderId: string,
  reviews: readonly Pick<RootMoveReview, "fileAssetId" | "token">[],
  override?: RootOverrideAction
) {
  return {
    resourceRef,
    targetRootFolderId,
    files: reviews.map((review) => ({ fileAssetId: review.fileAssetId, token: review.token })),
    ...(override ? { override: publicRootOverride(override) } : {}),
  };
}

export function rootMoveOperations(operations: readonly RootMoveOperation[] | undefined) {
  return (operations ?? []).filter((operation) => operation.rootMove !== undefined);
}

export function rootMovePolicyPath(resourceRef: string): string {
  return `/library/root-move-policy?resourceRef=${encodeURIComponent(resourceRef)}`;
}

/** Construct only the public command fields; execution evidence must never be echoed. */
export function publicRootOverride(action: RootOverrideAction): RootOverrideAction {
  return { slotKey: action.slotKey, rootFolderId: action.rootFolderId, expectedRevision: action.expectedRevision };
}

export function sameRootOverride(a: RootOverrideAction | undefined, b: RootOverrideAction | undefined): boolean {
  return a === undefined || b === undefined ? a === b :
    a.slotKey === b.slotKey && a.rootFolderId === b.rootFolderId && a.expectedRevision === b.expectedRevision;
}

export type RootMoveActionMode = "align" | "set" | "inherit";
export interface RootMoveSelection {
  resourceRef: string;
  mode: RootMoveActionMode;
  slotKey: string;
  targetRootFolderId: string;
  override?: RootOverrideAction;
  pending: boolean;
  context: string;
}

/** Selection is presentation state, never an authority grant; the server re-proves every action. */
export function rootMoveSelection(
  resourceRef: string,
  mode: RootMoveActionMode,
  slotKey: string,
  targetRootFolderId: string,
  policy: VideoRootPolicyView | null | undefined
): RootMoveSelection | null {
  if (policy && (policy.resourceRef !== resourceRef || !Array.isArray(policy.slots))) return null;
  const slot = policy?.slots.find((entry) => entry.key === slotKey);
  let override: RootOverrideAction | undefined;
  let target = targetRootFolderId;
  if (mode !== "align") {
    if (!policy || !slot || !slot.editable || !Number.isInteger(slot.revision) || slot.revision < 0 || slot.revision > 2_147_483_647) return null;
    target = mode === "inherit" ? slot.inheritedRootFolderId ?? "" : targetRootFolderId;
    override = { slotKey: slot.key, expectedRevision: slot.revision, rootFolderId: mode === "inherit" ? null : target };
  }
  if (!target) return null;
  const pending = Boolean(policy?.slots.some((entry) => entry.pending));
  const context = JSON.stringify({ resourceRef, mode, slotKey: mode === "align" ? "" : slotKey, target,
    override, profile: policy?.profile ?? null, placement: policy?.placement ?? null,
    slots: policy?.slots ?? null });
  return { resourceRef, mode, slotKey, targetRootFolderId: target, pending, context,
    ...(override ? { override: publicRootOverride(override) } : {}) };
}

export function isRootMovePreviewCurrent(preview: RootMovePreview | null | undefined, selection: RootMoveSelection | null): boolean {
  return Boolean(preview && selection && preview.resourceRef === selection.resourceRef &&
    preview.targetRoot.id === selection.targetRootFolderId && sameRootOverride(preview.override, selection.override));
}

export function canApplyRootMovePreview(preview: RootMovePreview | null | undefined, selection: RootMoveSelection | null): boolean {
  if (!preview || !selection || selection.pending || !isRootMovePreviewCurrent(preview, selection) || preview.truncated) return false;
  const movable = movableRootMoveRows(preview);
  if (preview.policyOnly === true) return Boolean(selection.override) && movable.length === 0;
  return movable.length > 0 && preview.transfer?.supported !== false;
}

export function rootMoveConfirmationContext(selection: RootMoveSelection | null, preview: RootMovePreview | null | undefined, authority = ""): string | null {
  if (!selection || !preview || !isRootMovePreviewCurrent(preview, selection)) return null;
  return JSON.stringify({ selection: selection.context, rows: preview.rows, totalFiles: preview.totalFiles,
    truncated: preview.truncated, policyOnly: preview.policyOnly === true, transfer: preview.transfer ?? null,
    destinationReview: preview.destinationReview ?? null, authority });
}
