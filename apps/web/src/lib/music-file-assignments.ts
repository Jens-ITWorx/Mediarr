import { t } from "../i18n/messages.js";
import { z } from "zod";

const uuid = z.string().uuid();
const text = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v));
const filename = text.max(1024).refine((v) => !/[\\/:]/.test(v) && v !== "." && v !== "..");
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const access = z.object({ canEdit: z.boolean(), reason: text.nullable() }).strict();
const ids = z
  .array(uuid)
  .max(500)
  .refine((v) => new Set(v).size === v.length);
const target = z
  .object({
    id: uuid,
    discNumber: count.positive(),
    trackNumber: count.positive(),
    title: text.max(512),
    available: z.boolean(),
  })
  .strict();
const scope = { albumId: uuid, editionId: uuid, fileAssetId: uuid };
const reviewSchema = z
  .object({
    ...scope,
    fileName: filename,
    missing: z.boolean(),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    currentTargetIds: z
      .array(uuid)
      .max(501)
      .refine((v) => new Set(v).size === v.length),
    truncated: z.boolean(),
    blockedReason: text.nullable(),
    targets: z.array(target).max(1000),
    access,
  })
  .strict();
const inventorySchema = z
  .object({
    albumId: uuid,
    page: count.positive(),
    pageSize: count.positive().max(200),
    totalFiles: count,
    hasMore: z.boolean(),
    access,
    files: z
      .array(
        z
          .object({
            fileAssetId: uuid,
            fileName: filename,
            sizeBytes: count.nullable(),
            missing: z.boolean(),
            detached: z.boolean(),
          })
          .strict()
      )
      .max(200),
  })
  .strict();
const targetsSchema = z
  .object({
    ...scope,
    page: count.positive(),
    pageSize: count.positive().max(200),
    totalTargets: count,
    hasMore: z.boolean(),
    access,
    targets: z.array(target).max(200),
  })
  .strict();
export type MusicAssignmentReview = z.infer<typeof reviewSchema>;
export type MusicAssignmentTarget = z.infer<typeof target>;
export type MusicFileSort = "path" | "size-desc" | "size-asc";
export function musicFilesPath(albumId: string) {
  return `/music/albums/${uuid.parse(albumId)}/file-assignments`;
}
export function musicFilePath(albumId: string, fileId: string) {
  return `${musicFilesPath(albumId)}/${uuid.parse(fileId)}`;
}
export function musicInventoryPath(albumId: string, page: number, sort: MusicFileSort) {
  return `${musicFilesPath(albumId)}?${new URLSearchParams({ page: String(count.positive().parse(page)), pageSize: "100", sort: z.enum(["path", "size-desc", "size-asc"]).parse(sort) })}`;
}
function ensure(condition: boolean): asserts condition {
  if (!condition) throw new Error(t("residual.music_assignment_evidence_is_invalid_or_changed_1420bc"));
}
function uniqueTargets(targets: MusicAssignmentTarget[]) {
  ensure(new Set(targets.map((t) => t.id)).size === targets.length);
}
function pageEvidence(page: number, size: number, total: number, length: number, more: boolean) {
  ensure(
    length === Math.min(size, Math.max(0, total - (page - 1) * size)) &&
      more === page * size < total
  );
}
export function parseMusicInventory(raw: unknown, albumId: string, page: number) {
  const value = inventorySchema.parse(raw);
  ensure(value.albumId === albumId && value.page === page && value.pageSize === 100);
  ensure(new Set(value.files.map((f) => f.fileAssetId)).size === value.files.length);
  pageEvidence(page, value.pageSize, value.totalFiles, value.files.length, value.hasMore);
  return value;
}
export function parseMusicAssignmentReview(raw: unknown, albumId: string, fileId: string) {
  const value = reviewSchema.parse(raw);
  ensure(value.albumId === albumId && value.fileAssetId === fileId);
  uniqueTargets(value.targets);
  ensure(
    value.truncated ||
      (value.currentTargetIds.length <= 500 &&
        value.currentTargetIds.every((id) => value.targets.some((t) => t.id === id)))
  );
  return value;
}
export function parseMusicTargetPage(raw: unknown, view: MusicAssignmentReview, page: number) {
  const value = targetsSchema.parse(raw);
  ensure(
    value.albumId === view.albumId &&
      value.editionId === view.editionId &&
      value.fileAssetId === view.fileAssetId &&
      value.page === page &&
      value.pageSize === 100
  );
  uniqueTargets(value.targets);
  pageEvidence(page, value.pageSize, value.totalTargets, value.targets.length, value.hasMore);
  return value;
}
export function musicSelection(targetIds: string[]) {
  return [...ids.parse(targetIds)].sort();
}
export function sameMusicSelection(a: string[], b: string[]) {
  return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}
export function musicAssignmentPayload(view: MusicAssignmentReview, selected: string[]) {
  const targetIds = musicSelection(selected);
  ensure(view.access.canEdit && !view.missing && !view.truncated && !view.blockedReason);
  ensure(targetIds.every((id) => view.targets.some((t) => t.id === id && t.available)));
  ensure(!sameMusicSelection(view.currentTargetIds, targetIds));
  return { reviewMode: "selection" as const, revision: view.revision, targetIds };
}
export function currentMusicAssignmentPayload(
  base: MusicAssignmentReview,
  fresh: MusicAssignmentReview,
  selected: string[]
) {
  ensure(
    base.revision === fresh.revision &&
      base.editionId === fresh.editionId &&
      base.albumId === fresh.albumId &&
      base.fileAssetId === fresh.fileAssetId
  );
  ensure(JSON.stringify(base) === JSON.stringify(fresh));
  return musicAssignmentPayload(fresh, selected);
}
export function parseMusicAssignmentAck(
  raw: unknown,
  base: MusicAssignmentReview,
  selected: string[]
) {
  const parsed = reviewSchema
    .extend({ mediaBytesMutated: z.literal(false) })
    .strict()
    .parse(raw);
  const { mediaBytesMutated: _untouched, ...review } = parsed;
  const value = parseMusicAssignmentReview(review, base.albumId, base.fileAssetId);
  ensure(
    value.editionId === base.editionId &&
      sameMusicSelection(value.currentTargetIds, selected) &&
      !value.truncated &&
      !value.blockedReason
  );
  return value;
}
export function musicTrackLabel(t: MusicAssignmentTarget) {
  return `${t.discNumber}.${t.trackNumber} ${t.title}`;
}
export function musicAssignmentFailure(status?: number) {
  if (status === 401 || status === 403) return t("residual.access_changed_reload_before_reviewing_again_1e2cc6");
  if (status === 409) return t("residual.assignments_changed_reload_and_review_the_current_se_bac6be");
  if (status === 503) return t("residual.changes_are_currently_unavailable_reload_to_check_ac_3350a1");
  return t("residual.the_result_could_not_be_verified_reload_before_anoth_20cacd");
}
