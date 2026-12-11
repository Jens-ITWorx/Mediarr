import { t } from "../i18n/messages.js";
export type RenameOperationStatus =
  "planned" | "executing" | "metadata_pending" | "completed" | "needs_review" | "cancelled";

export interface RenameReviewFile {
  sourcePath: string;
  targetPath: string;
  sha256: string;
  sizeBytes: number;
}

export interface RenameReviewRowSnapshot {
  fileAssetId: string;
  currentPath: string;
  proposedPath: string | null;
  status: "ready" | "unchanged" | "needs_review";
}

export interface RenameReviewResult {
  resourceRef: string;
  fileAssetId: string;
  token: string;
  files: RenameReviewFile[];
  row: RenameReviewRowSnapshot;
}

export interface RenameOperation {
  planId: string;
  fileAssetId: string;
  status: RenameOperationStatus;
  error: string | { message?: string } | null;
  files: RenameReviewFile[];
  createdAt: string;
  updatedAt: string;
}

export interface RenameOperationsResult {
  operations: RenameOperation[];
}

export function canRunRenameMutation(
  role: unknown,
  observe: unknown,
  semantics: { mode?: unknown; allowsDestructive?: unknown } | null | undefined
): boolean {
  const mode = semantics?.mode;
  const knownMode = ["normal", "paused", "maintenance", "safe", "drain"].includes(
    typeof mode === "string" ? mode : ""
  );
  return (
    role === "admin" &&
    observe === false &&
    knownMode &&
    mode !== "safe" &&
    semantics?.allowsDestructive === true
  );
}

export function canReviewRenameRow(
  previewTruncated: boolean,
  row: { status: string; companionsTruncated?: boolean }
): boolean {
  return !previewTruncated && row.status === "ready" && row.companionsTruncated !== true;
}

export function isOriginalRenamePlanReviewable(
  files: readonly RenameReviewFile[] | null | undefined
): boolean {
  if (!Array.isArray(files) || files.length === 0 || files.length > 101) return false;
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const file of files) {
    if (
      !file ||
      typeof file !== "object" ||
      typeof file.sourcePath !== "string" ||
      !file.sourcePath.trim() ||
      typeof file.targetPath !== "string" ||
      !file.targetPath.trim() ||
      typeof file.sha256 !== "string" ||
      !file.sha256.trim() ||
      !Number.isInteger(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      sources.has(file.sourcePath) ||
      targets.has(file.targetPath)
    ) {
      return false;
    }
    sources.add(file.sourcePath);
    targets.add(file.targetPath);
  }
  return true;
}

export function renameReviewPath(resourceRef: string, fileAssetId: string): string {
  return `/library/rename-review?resourceRef=${encodeURIComponent(resourceRef)}&fileAssetId=${encodeURIComponent(fileAssetId)}`;
}

export function renameOperationsPath(resourceRef: string): string {
  return `/library/rename-operations?resourceRef=${encodeURIComponent(resourceRef)}`;
}

export function parseMusicRenameQueued(
  value: unknown,
  planId: string
): { planId: string; jobId: string } {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(t("residual.unverified_rename_acknowledgement_reload_operations__0741bd"));
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).sort().join(",") !== "jobId,planId" ||
    row.planId !== planId ||
    !/^rename-[a-f0-9]{64}$/.test(planId) ||
    typeof row.jobId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(row.jobId)
  )
    throw new Error(t("residual.unverified_rename_acknowledgement_reload_operations__0741bd"));
  return { planId, jobId: row.jobId };
}

export function buildRenameApplyPayload(
  review: Pick<RenameReviewResult, "resourceRef" | "fileAssetId" | "token">
): Pick<RenameReviewResult, "resourceRef" | "fileAssetId" | "token"> {
  return {
    resourceRef: review.resourceRef,
    fileAssetId: review.fileAssetId,
    token: review.token,
  };
}

export function canRecoverRenameOperation(status: string): boolean {
  return status === "metadata_pending";
}

export function canCancelRenameOperation(status: string): boolean {
  return status === "planned" || status === "needs_review";
}

export function canResumeRenameOperation(status: string): boolean {
  return status === "needs_review";
}

export function canOfferRenameResume(
  status: string,
  files: readonly RenameReviewFile[] | null | undefined,
  resourceRef?: string
): boolean {
  return (
    !resourceRef?.startsWith("album:") &&
    canResumeRenameOperation(status) &&
    isOriginalRenamePlanReviewable(files)
  );
}

export function isPendingRenameOperation(status: string): boolean {
  return status === "planned" || status === "executing" || status === "metadata_pending";
}

export function isRenameReviewCurrent(
  review: RenameReviewResult,
  resourceRef: string,
  fileAssetId: string,
  previewRow: RenameReviewRowSnapshot
): boolean {
  if (
    !review ||
    typeof review !== "object" ||
    !review.row ||
    typeof review.row !== "object" ||
    review.resourceRef !== resourceRef ||
    review.fileAssetId !== fileAssetId ||
    typeof review.token !== "string" ||
    !review.token.trim() ||
    review.row.fileAssetId !== fileAssetId ||
    review.row.status !== "ready" ||
    previewRow.fileAssetId !== fileAssetId ||
    previewRow.status !== "ready" ||
    !previewRow.proposedPath ||
    review.row.currentPath !== previewRow.currentPath ||
    review.row.proposedPath !== previewRow.proposedPath ||
    !Array.isArray(review.files) ||
    review.files.length === 0
  ) {
    return false;
  }

  const sources = new Set<string>();
  const targets = new Set<string>();
  if (resourceRef.startsWith("album:")) {
    const file = review.files[0];
    const directory = (value: string) =>
      value.replaceAll("\\", "/").slice(0, value.replaceAll("\\", "/").lastIndexOf("/"));
    if (
      review.files.length !== 1 ||
      !file ||
      !/^[a-f0-9]{64}$/.test(review.token) ||
      typeof file.sourcePath !== "string" ||
      typeof file.targetPath !== "string" ||
      file.sourcePath.length > 8192 ||
      file.targetPath.length > 8192 ||
      /[\u0000-\u001f\u007f]/.test(file.sourcePath + file.targetPath) ||
      directory(file.sourcePath) !== directory(file.targetPath) ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.sizeBytes)
    )
      return false;
  }
  for (const file of review.files) {
    if (
      !file ||
      typeof file !== "object" ||
      typeof file.sourcePath !== "string" ||
      !file.sourcePath.trim() ||
      typeof file.targetPath !== "string" ||
      !file.targetPath.trim() ||
      typeof file.sha256 !== "string" ||
      !file.sha256.trim() ||
      !Number.isFinite(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      sources.has(file.sourcePath) ||
      targets.has(file.targetPath)
    ) {
      return false;
    }
    sources.add(file.sourcePath);
    targets.add(file.targetPath);
  }

  return review.files.some(
    (file) =>
      file.sourcePath === previewRow.currentPath && file.targetPath === previewRow.proposedPath
  );
}
