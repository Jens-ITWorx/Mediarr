import { t } from "../i18n/messages.js";
export interface AssignmentTargetBase {
  id: string;
  available?: boolean;
}

export interface AssignmentTarget extends AssignmentTargetBase {
  episodeId: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string | null;
  slotKey: string;
}

export interface MovieAssignmentTarget extends AssignmentTargetBase {
  editionId: string;
  editionName: string | null;
  slotKey: string;
}

export interface AssignmentReviewBase<TTarget extends AssignmentTargetBase> {
  fileAssetId: string;
  path: string;
  revision: string;
  currentTargetIds: string[];
  currentEpisodeIds?: string[];
  currentEditionIds?: string[];
  targets: TTarget[];
  truncated: boolean;
  blockedReason?: string | null;
}

export interface AssignmentFile {
  fileAssetId: string;
  path: string;
  sizeBytes: number;
  currentTargetIds?: string[];
  detached: boolean;
}

export interface AssignmentInventoryBase<TTarget extends AssignmentTargetBase> {
  files: AssignmentFile[];
  targets: TTarget[];
  truncated: boolean;
}

export interface PagedAssignmentInventory<
  TTarget extends AssignmentTargetBase,
> extends AssignmentInventoryBase<TTarget> {
  page: number;
  pageSize: number;
  totalFiles: number;
  hasMore: boolean;
}

export type AssignmentFileSort = "path" | "size-desc" | "size-asc";

export function assignmentInventoryPath(
  path: string,
  page: number,
  sort: AssignmentFileSort,
  reviewMode?: "selection"
) {
  const query = new URLSearchParams({ page: String(page), pageSize: "100", sort });
  if (reviewMode) query.set("reviewMode", reviewMode);
  return `${path}?${query}`;
}

export interface AssignmentTargetPage<TTarget extends AssignmentTargetBase> {
  targets: TTarget[];
  page: number;
  pageSize: number;
  totalTargets: number;
  hasMore: boolean;
}

export interface AssignmentSelectionReview<TTarget extends AssignmentTargetBase> {
  review: AssignmentReviewBase<TTarget>;
  targetIds: string[];
}

export function assignmentSelectionPath(path: string) {
  return `${path}?reviewMode=selection`;
}

export function assignmentTargetsPath(path: string, page: number) {
  return `${path}/targets?${new URLSearchParams({ page: String(page), pageSize: "100" })}`;
}

export function assignmentSelectionReviewPayload(targetIds: string[]) {
  if (targetIds.length > 500 || new Set(targetIds).size !== targetIds.length)
    throw new Error(t("residual.select_at_most_500_unique_targets_d4ddf2"));
  return { targetIds: [...targetIds].sort() };
}

export function updateAssignmentSelection(
  selected: string[],
  target: AssignmentTargetBase,
  checked: boolean
) {
  if (!checked) return selected.filter((id) => id !== target.id);
  if (target.available === false) throw new Error(t("residual.this_target_is_occupied_903a94"));
  return assignmentSelectionReviewPayload([...new Set([...selected, target.id])]).targetIds;
}

export function assignmentSelectionPayload<TTarget extends AssignmentTargetBase>(
  preview: AssignmentSelectionReview<TTarget> | null,
  targetIds: string[],
  confirmed: boolean,
  authorized: boolean
) {
  const proposed = assignmentSelectionReviewPayload(targetIds).targetIds;
  if (!preview || JSON.stringify([...preview.targetIds].sort()) !== JSON.stringify(proposed))
    throw new Error(t("residual.review_this_exact_selection_before_applying_8d2588"));
  return {
    ...assignmentPayload(preview.review, proposed, confirmed, authorized),
    reviewMode: "selection" as const,
  };
}

export type AssignmentReview = AssignmentReviewBase<AssignmentTarget> & {
  currentEpisodeIds: string[];
};

export type MovieAssignmentReview = AssignmentReviewBase<MovieAssignmentTarget> & {
  currentEditionIds: string[];
};

export type AssignmentInventory = AssignmentInventoryBase<AssignmentTarget>;
export type MovieAssignmentInventory = AssignmentInventoryBase<MovieAssignmentTarget>;

export function assignmentPath(seriesId: string, fileAssetId?: string): string {
  return fileAssignmentPath("series", seriesId, fileAssetId);
}

export function movieAssignmentPath(movieId: string, fileAssetId?: string): string {
  return fileAssignmentPath("movies", movieId, fileAssetId);
}

function fileAssignmentPath(domain: "series" | "movies", itemId: string, fileAssetId?: string) {
  const base = `/${domain}/${encodeURIComponent(itemId)}/file-assignments`;
  return fileAssetId === undefined ? base : `${base}/${encodeURIComponent(fileAssetId)}`;
}

export function sortAssignmentFiles(files: AssignmentFile[], order: AssignmentFileSort) {
  return [...files].sort(
    (a, b) =>
      (order === "path"
        ? 0
        : order === "size-desc"
          ? b.sizeBytes - a.sizeBytes
          : a.sizeBytes - b.sizeBytes) ||
      a.path.localeCompare(b.path) ||
      a.fileAssetId.localeCompare(b.fileAssetId)
  );
}

export function assignmentIntentChanged<TTarget extends AssignmentTargetBase>(
  review: AssignmentReviewBase<TTarget>,
  targetIds: string[],
  ownerIdForTarget: (target: TTarget) => string
): boolean {
  const currentTargetIds = [...review.currentTargetIds].sort();
  const proposedTargetIds = [...targetIds].sort();
  const currentOwnerIds = [
    ...new Set(review.currentEpisodeIds ?? review.currentEditionIds ?? []),
  ].sort();
  const proposedOwnerIds = [
    ...new Set(
      targetIds.flatMap((id) => {
        const target = review.targets.find((entry) => entry.id === id);
        return target ? [ownerIdForTarget(target)] : [];
      })
    ),
  ].sort();

  return (
    JSON.stringify(proposedTargetIds) !== JSON.stringify(currentTargetIds) ||
    JSON.stringify(proposedOwnerIds) !== JSON.stringify(currentOwnerIds)
  );
}

export function assignmentPayload<TTarget extends AssignmentTargetBase>(
  review: AssignmentReviewBase<TTarget>,
  targetIds: string[],
  confirmed: boolean,
  authorized: boolean
): { revision: string; targetIds: string[] } {
  if (!authorized || !confirmed)
    throw new Error(t("residual.current_administrator_access_and_confirmation_are_re_506dc0"));
  if (review.truncated || !review.revision || review.blockedReason)
    throw new Error(t("residual.reload_complete_file_assignment_evidence_before_appl_f4b41a"));
  if (
    targetIds.length > 500 ||
    new Set(targetIds).size !== targetIds.length ||
    targetIds.some(
      (id) => !review.targets.some((target) => target.id === id && target.available !== false)
    )
  )
    throw new Error(t("residual.select_only_available_targets_for_this_item_2f134b"));
  return { revision: review.revision, targetIds: [...targetIds].sort() };
}

export function assignmentLabel(target: AssignmentTarget): string {
  return `S${String(target.seasonNumber).padStart(2, "0")}E${String(target.episodeNumber).padStart(2, "0")} - ${target.slotKey}${target.title ? ` - ${target.title}` : ""}`;
}

export function movieAssignmentLabel(target: MovieAssignmentTarget): string {
  return `${target.editionName || t("residual.edition_value0_6242ce", { value0: target.editionId })} - ${target.slotKey}`;
}
