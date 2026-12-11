import { qualityProfileImpactRequestSchema } from "../quality-profile-impact.js";
import { attentionListQuerySchema,attentionActionRequestSchema } from "../attention.js";
/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postOperationsChangesApplyBodySchema = z.object({
  area: z.string(),
  before: z.unknown(),
  after: z.unknown(),
  reason: z.string().optional(),
  rollback: z.unknown().optional(),
});

export const postOperationsChangesPlanNamingBodySchema = z
  .object({ templates: z.record(z.string().max(64), z.string().min(1).max(1024)) })
  .strict();

export const postOperationsChangesPlanRepresentationBodySchema = z
  .object({
    profileId: z.string().min(1).max(64),
    slots: z
      .array(
        z.object({
          key: z.string().min(1).max(32),
          label: z.string().min(1).max(64),
          qualityProfileId: z.string().nullable().default(null),
          rootFolderId: z.string().nullable().default(null),
          clientTag: z.string().max(32).nullable().default(null),
          required: z.boolean().default(true),
        })
      )
      .min(1)
      .max(32),
  })
  .strict();

export const postOperationsChangesPlanProfileBodySchema = qualityProfileImpactRequestSchema;

export const postOperationsChangesPlanRootBodySchema = z.object({
  domain: z.string(),
  oldRoot: z.string(),
  newRoot: z.string(),
});

export const postOperationsAttentionByIdActionBodySchema = attentionActionRequestSchema;

export const postOperationsAttentionByIdResolveParamsSchema = z.object({ id: z.string() });

export const postOperationsAttentionByIdSnoozeBodySchema = z.object({
  hours: z.number().positive().default(24),
  expectedRevision:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  operationId:z.string().uuid().optional(),
});

export const getOperationsAttentionQuerySchema = attentionListQuerySchema;

export const postOperationsUndoBodySchema = z.object({
  items: z
    .array(z.object({ kind: z.enum(["config-change", "recycle-item"]), id: z.string().min(1) }))
    .min(1)
    .max(50),
});

export const getOperationsUndoQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export const putOperationsObserveBodySchema = z.object({ enabled: z.boolean() });

export const getOperationsAnalyticsQuerySchema = z
  .object({ days: z.coerce.number().int().min(1).max(365).default(30) })
  .strict();
