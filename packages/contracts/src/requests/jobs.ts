/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";
import { videoComparisonReviewSchema } from "../video-comparison.js";

export const getDecisionsByIdReplayQuerySchema = z
  .object({ profileId: z.string().uuid().optional() })
  .strict();

export const getDecisionsByIdReplayParamsSchema = z.object({ id: z.string().uuid() }).strict();

export const getDecisionsQuerySchema = z.object({
  resourceRef: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const getDownloadsQuerySchema = z.object({
  resourceRef: z.string().trim().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  state: z.enum(["all", "active", "history"]).default("all"),
  q: z.string().trim().max(200).default(""),
  cursor: z.string().min(1).max(8192).regex(/^[A-Za-z0-9_-]+$/).optional(),
});

export const postSearchAcquireBodySchema = z.object({ resourceRef: z.string().min(1) });

export const postSearchAcquireCandidateBodySchema = z
  .object({
    resourceRef: z.string().min(1),
    groupKey: z.string().min(1),
    attemptId: z.string().uuid(),
    reviewId: z.string().uuid().optional(),
    videoComparisonReview: videoComparisonReviewSchema.optional(),
    representationTag: z.string().min(1).optional(),
    representationSlotKey: z.string().min(1).optional(),
    /** "Grab anyway": the exact rejection reasons the operator accepted for this release. */
    override: z.strictObject({ reasons: z.array(z.string().min(1).max(1000)).min(1).max(50) }).optional(),
  })
  .strict().refine(value => !value.videoComparisonReview || /^(movie|episode):/.test(value.resourceRef));

export const getSearchInteractiveStreamQuerySchema_9563 = z.string().min(1).optional();

export const getSearchInteractiveStreamQuerySchema = z.string().min(1);

export const getSearchSoulseekQuerySchema = z
  .object({ resourceRef: z.string().min(1).max(200) })
  .strict();

export const getEventsQuerySchema = z.object({
  correlationId: z.string().optional(),
  resourceRef: z.string().optional(),
  type: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const postJobsByIdCancelResponseSchema = z.object({ ok: z.literal(true) });

export const getJobsByIdParamsSchema = z.object({ id: z.string() });

export const getJobsQuerySchema = z.string().optional();
