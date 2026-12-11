import { t } from "../i18n/messages.js";
import { z } from "zod";

export const MUSIC_RECOVERY_PAGE_SIZE = 25;
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) => z.string().min(1).max(max).refine((s) => !/[\u0000-\u001f\u007f-\u009f]/.test(s));
const state = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_-]*$/);
const timestamp = z.string().min(1).max(64).refine((s) => Number.isFinite(Date.parse(s)));
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const filename = text(1024).refine((s) => !/[\\/:]/.test(s) && s !== "." && s !== "..");
const planSchema = z.object({
  planId: uuid,
  revision: revision.nullable(),
  status: z.enum(["pending", "completed"]),
  journalStatus: state,
  trackTitle: text(4096).nullable(),
  discNumber: z.number().int().min(1).max(10000).nullable(),
  trackNumber: z.number().int().min(1).max(10000).nullable(),
  fileName: filename.nullable(),
  createdAt: timestamp,
  completedAt: timestamp.nullable(),
  recoverable: z.boolean(),
  blockedReason: text(2048).nullable(),
}).strict().refine((p) => !p.recoverable || (
  p.status === "pending" && p.journalStatus === "completed" && p.revision !== null && p.blockedReason === null
)).refine((p) => p.status !== "pending" || p.completedAt === null);

const pageSchema = z.object({
  transferId: uuid,
  albumId: uuid,
  state,
  access: z.object({ allowed: z.boolean(), reason: text(2048).nullable() }).strict(),
  plans: z.array(planSchema).max(MUSIC_RECOVERY_PAGE_SIZE),
  page: z.object({ offset: count, limit: z.literal(MUSIC_RECOVERY_PAGE_SIZE), total: count, hasMore: z.boolean() }).strict(),
}).strict().refine((p) => new Set(p.plans.map((row) => row.planId.toLowerCase())).size === p.plans.length)
  .refine((p) => p.plans.length === Math.min(p.page.limit, Math.max(0, p.page.total - p.page.offset)))
  .refine((p) => p.page.hasMore === (p.page.offset + p.plans.length < p.page.total));

export type MusicRecoveryPlan = z.infer<typeof planSchema>;
export type MusicRecoveryPage = z.infer<typeof pageSchema>;
export interface MusicRecoveryReview {
  transferId: string;
  albumId: string;
  state: string;
  offset: number;
  plan: MusicRecoveryPlan;
}

export function musicTransferId(activityId: string): string | null {
  if (!activityId.startsWith("soulseek:")) return null;
  const id = activityId.slice(9);
  return uuid.safeParse(id).success ? id : null;
}

export function musicRecoveryPath(transferId: string, offset = 0): string {
  if (!uuid.safeParse(transferId).success || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error(t("residual.invalid_music_recovery_context_cbf39c"));
  return `/music/transfers/${transferId}/import-fulfillments?${new URLSearchParams({ offset: String(offset), limit: String(MUSIC_RECOVERY_PAGE_SIZE) })}`;
}

export function parseMusicRecoveryPage(value: unknown, transferId: string, offset: number): MusicRecoveryPage {
  const parsed = pageSchema.safeParse(value);
  if (!parsed.success || parsed.data.transferId !== transferId || parsed.data.page.offset !== offset)
    throw new Error(t("residual.the_server_returned_an_invalid_music_import_recovery_eac211"));
  return parsed.data;
}

export function musicRecoveryReview(page: MusicRecoveryPage, plan: MusicRecoveryPlan): MusicRecoveryReview {
  return { transferId: page.transferId, albumId: page.albumId, state: page.state, offset: page.page.offset, plan };
}

export function currentMusicRecoveryReview(review: MusicRecoveryReview, page: MusicRecoveryPage): boolean {
  const current = page.plans.find((p) => p.planId === review.plan.planId);
  return review.transferId === page.transferId && review.albumId === page.albumId && review.state === page.state &&
    review.offset === page.page.offset && !!current && JSON.stringify(current) === JSON.stringify(review.plan);
}

export function musicRecoveryPayload(review: MusicRecoveryReview, page: MusicRecoveryPage, confirmed: boolean) {
  if (!confirmed || !page.access.allowed || !review.plan.recoverable || !currentMusicRecoveryReview(review, page) ||
      !revision.safeParse(review.plan.revision).success)
    throw new Error(t("residual.recovery_evidence_or_access_changed_review_the_curre_d8e1ac"));
  return { expectedRevision: review.plan.revision as string };
}

const acknowledgementSchema = z.object({
  transferId: uuid, planId: uuid, status: z.literal("completed"), trackId: uuid, fileAssetId: uuid,
  fileName: filename, remainingPending: count, transferState: z.literal("needs_review"),
}).strict();
export type MusicRecoveryAcknowledgement = z.infer<typeof acknowledgementSchema>;

export function parseMusicRecoveryAcknowledgement(value: unknown, review: MusicRecoveryReview): MusicRecoveryAcknowledgement {
  const parsed = acknowledgementSchema.safeParse(value);
  if (!parsed.success || parsed.data.transferId !== review.transferId || parsed.data.planId !== review.plan.planId ||
      (review.plan.fileName !== null && parsed.data.fileName !== review.plan.fileName))
    throw new Error(t("residual.recovery_acknowledgement_could_not_be_verified_refre_736135"));
  return parsed.data;
}

export function musicRecoveryFailure(status?: number): string {
  if (status === 401) return t("residual.your_session_expired_sign_in_again_before_reviewing__21f719");
  if (status === 403) return t("residual.recovery_is_not_permitted_by_current_account_or_runt_740812");
  if (status === 409) return t("residual.the_recovery_evidence_changed_review_the_current_pla_144665");
  if (status === 503) return t("residual.recovery_is_temporarily_unavailable_refresh_the_reco_14727e");
  return t("residual.recovery_was_not_confirmed_refresh_the_records_befor_7df542");
}
