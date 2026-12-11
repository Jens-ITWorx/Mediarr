/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postAudiobooksByIdRepresentationsByRepIdRetirementBodySchema = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const postAudiobooksUpgradeDetectionBodySchema = z
  .object({
    after: z.string().uuid().nullable().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()
  .optional();

export const postAudiobooksByIdRepresentationWishesBodySchema = z
  .object({
    purpose: z.enum(["alternative", "upgrade"]),
    audioTarget: z.unknown().optional(),
  })
  .strict();

export const requestSchema_a02d6bff1c = z
  .object({ id: z.string().uuid(), repId: z.string().uuid() })
  .strict();

export const requestSchema_7dfad0fa2e = z
  .object({ id: z.string().uuid(), wishId: z.string().uuid() })
  .strict();

export const postAudiobooksByIdPublishBodySchema = z.object({
  integrationId: z.string(),
  representationId: z.string().optional(),
});

export const getAudiobooksByIdParamsSchema = z.object({ id: z.string() });

export const postAudiobooksByIdRepresentationsByRepIdM4bBodySchema = z
  .object({ recycleSources: z.boolean().default(false), bitrate: z.string().optional() })
  .optional();

export const postAudiobooksByIdRepresentationsByRepIdM4bParamsSchema = z.object({
  id: z.string(),
  repId: z.string(),
});

export const putAudiobooksByIdDesiredReconfigurationQuerySchema = z.strictObject({});

export const requestSchema_96101dbec7 = z.strictObject({
  id: z.string().uuid(),
  repId: z.string().uuid(),
});

export const putAudiobooksByIdChaptersBodySchema = z.object({
  expectedRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  chapters: z
    .array(
      z.object({
        idx: z.number().int(),
        title: z.string().max(4096),
        startSeconds: z.number(),
        endSeconds: z.number().nullable().optional(),
      })
    )
    .max(10_000),
});

export const getAudiobooksByIdPublicationDateMetadataQuerySchema = z.object({}).strict();

export const postAudiobooksByIdImportFulfillmentsByPlanIdRecoverParamsSchema = z.object({
  id: z.string().uuid(),
  planId: z.string().uuid(),
});

export const putAudiobooksByIdMonitoringParamsSchema = z.object({ id: z.string().uuid() });

export const postAudiobooksBodySchema_275a = z.string().optional();

export const postAudiobooksByIdImportBodySchema = z.string();

export const putAudiobooksByIdMonitoringBodySchema = z
  .object({ expectedMonitored: z.boolean(), monitored: z.boolean() })
  .strict();

export const postAudiobooksBodySchema_d49b = z
  .array(
    z.object({
      type: z.enum([
        "isbn",
        "audible-asin",
        "amazon-asin",
        "openlibrary-work",
        "openlibrary-edition",
        "goodreads",
        "google-books",
      ]),
      value: z.string(),
      provider: z.string(),
    })
  )
  .optional();

export const postAudiobooksBodySchema_4bec = z.number().int().positive().optional();

export const postAudiobooksBodySchema_ce17 = z.string().max(256).optional();

export const postAudiobooksBodySchema_6bf0 = z.boolean().nullable().optional();

export const postAudiobooksBodySchema_31d4 = z.number().int().optional();

export const postAudiobooksBodySchema_308d = z.number().optional();

export const postAudiobooksBodySchema = z.string().min(1);

export const getAudiobooksSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(200),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

export const putAudiobooksByIdSubtitleMetadataBodySchema = z.string().regex(/^[a-f0-9]{64}$/);

export const requestSchema_ec29ef3386 = z.object({ id: z.string().uuid() }).strict();

export const putAudiobooksByIdQualityPolicyBodySchema = z
  .object({
    qualityProfileId: z.string().uuid().nullable(),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    expectedPolicyRevision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const getAudiobooksByIdQualityPolicyQuerySchema = z
  .object({ profileId: z.union([z.string().uuid(), z.literal("default")]).optional() })
  .strict();
