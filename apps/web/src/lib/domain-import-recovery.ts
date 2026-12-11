import { z } from "zod";

const uuid = z.string().uuid();
const domain = z.enum(["podcast", "periodical", "creator", "comic"]);
const status = z.enum(["pending", "needs_review", "completed"]);
const recordedStatus = z.string().max(100).nullable();
const recoveryAttempt = z
  .object({
    reviewId: uuid,
    jobId: uuid,
    status: z.enum(["queued", "running", "paused", "succeeded", "failed", "cancelled"]).nullable(),
    requestedAt: z.string().datetime({ offset: true }),
    finishedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();
const row = z
  .object({
    planId: uuid,
    domain,
    entityId: uuid,
    status: z.enum(["pending", "needs_review"]),
    journalStatus: recordedStatus,
    originStatus: recordedStatus,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();
const page = z
  .object({ items: z.array(row).max(50), nextCursor: z.string().min(1).max(512).nullable() })
  .strict()
  .refine((value) => new Set(value.items.map((item) => item.planId)).size === value.items.length);
const detail = z
  .object({
    version: z.literal(1),
    planId: uuid,
    domain,
    entityId: uuid,
    subjectTitle: z.string().max(1024).nullable(),
    status,
    journalStatus: recordedStatus,
    originJobId: uuid.nullable(),
    originStatus: recordedStatus,
    recoveryAttempt: recoveryAttempt.nullable(),
    reviewRevision: z.string().regex(/^[a-f0-9]{64}$/),
    canRequest: z.boolean(),
    reason: z
      .enum([
        "already_completed",
        "original_job_active",
        "original_plan_invalidated",
        "recovery_job_active",
        "recovery_job_unknown",
      ])
      .nullable(),
  })
  .strict()
  .refine((value) =>
    value.canRequest
      ? value.status !== "completed" &&
        value.journalStatus !== "invalidated" &&
        !["queued", "running", "paused"].includes(value.originStatus ?? "") &&
        (!value.recoveryAttempt ||
          ["succeeded", "failed", "cancelled"].includes(value.recoveryAttempt.status ?? "")) &&
        value.reason === null
      : value.reason !== null
  );
const acknowledgement = z.object({ accepted: z.literal(true), planId: uuid, jobId: uuid }).strict();

export type DomainImportRecoveryPage = z.infer<typeof page>;
export type DomainImportRecoveryDetail = z.infer<typeof detail>;
/** Changed physical evidence alone cannot settle a lost acknowledgement of an issued request. */
export function resolvesUnknownDomainImport(
  review: DomainImportRecoveryDetail,
  priorReviewId: string | null
): boolean {
  return (
    review.status === "completed" ||
    (review.recoveryAttempt !== null &&
      review.recoveryAttempt.reviewId !== priorReviewId &&
      review.recoveryAttempt.status !== null)
  );
}
export function domainImportListPath(cursor: string | null): string {
  const query = new URLSearchParams({ limit: "20" });
  if (cursor !== null) query.set("cursor", cursor);
  return `/import-completions?${query}`;
}
export function parseDomainImportPage(value: unknown): DomainImportRecoveryPage | null {
  const parsed = page.safeParse(value);
  return parsed.success ? parsed.data : null;
}
export function parseDomainImportDetail(
  value: unknown,
  planId: string
): DomainImportRecoveryDetail | null {
  const parsed = detail.safeParse(value);
  return parsed.success && parsed.data.planId === planId ? parsed.data : null;
}
/** Every displayed fact, including the canonical title, belongs to the server's current review. */
export function domainImportRequest(
  review: DomainImportRecoveryDetail,
  current: DomainImportRecoveryDetail
): { expectedRevision: string } | null {
  const selected = detail.safeParse(review),
    fresh = detail.safeParse(current);
  return selected.success &&
    fresh.success &&
    selected.data.canRequest &&
    fresh.data.canRequest &&
    JSON.stringify(selected.data) === JSON.stringify(fresh.data)
    ? { expectedRevision: fresh.data.reviewRevision }
    : null;
}
export function parseDomainImportAcknowledgement(
  value: unknown,
  planId: string
): { accepted: true; planId: string; jobId: string } | null {
  const parsed = acknowledgement.safeParse(value);
  return parsed.success && parsed.data.planId === planId ? parsed.data : null;
}
