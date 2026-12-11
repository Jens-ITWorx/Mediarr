/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const formatSchema = z.enum(["epub", "pdf", "azw3", "mobi"]);

export const qualityProfileIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,200}$/)
  .nullable();

export const addFormatSchema = z.object({
  format: formatSchema,
  requirement: z.enum(["required", "optional"]).default("required"),
  qualityProfileId: qualityProfileIdSchema.optional(),
});

export const postBooksWorksByIdSearchBodySchema = z.object({
  format: formatSchema,
  targetId: z.string().min(1).nullable().optional(),
  editionId: z.string().nullable().optional(),
});

export const getBooksWorksByIdParamsSchema = z.object({ id: z.string() });

export const putBooksWorksByIdFormatsByFormatEditionBodySchema = z.object({
  targetId: z.string().min(1),
  expectedEditionId: z.string().nullable(),
  editionId: z.string().nullable(),
});

export const putBooksWorksByIdFormatsByFormatEditionParamsSchema = z.object({
  id: z.string(),
  format: formatSchema,
});

export const putBooksWorksByIdFormatsBodySchema = z.object({
  expectedTargets: z
    .array(
      z.object({
        id: z.string().min(1),
        format: formatSchema,
        editionId: z.string().nullable(),
        qualityProfileId: qualityProfileIdSchema,
        requirement: z.enum(["required", "optional"]),
        monitored: z.boolean(),
      })
    )
    .max(8),
  formats: z
    .array(
      z.object({
        format: formatSchema,
        requirement: z.enum(["required", "optional"]).default("required"),
        editionId: z.string().nullable().optional(),
        qualityProfileId: qualityProfileIdSchema,
        monitored: z.boolean().default(true),
      })
    )
    .max(8),
});

export const postBooksWorksByIdSeriesFollowBodySchema = z
  .object({
    expectedWorkMonitored: z.boolean(),
    expectedAuthorId: z.string().min(1).max(200),
    expectedAuthorMonitored: z.boolean(),
    expectedTargets: putBooksWorksByIdFormatsBodySchema.shape.expectedTargets,
    follow: z.boolean(),
  })
  .strict();

export const putBooksWorksByIdEditionsByEditionIdMonitoringBodySchema = z
  .object({
    expectedMonitored: z.boolean(),
    expectedWorkMonitored: z.boolean(),
    expectedAuthorId: z.string().min(1),
    expectedAuthorMonitored: z.boolean(),
    monitored: z.boolean(),
  })
  .strict();

export const putBooksWorksByIdEditionsByEditionIdMonitoringParamsSchema = z.object({
  id: z.string().min(1),
  editionId: z.string().min(1),
});

export const putBooksWorksByIdMonitoringBodySchema = z
  .object({
    expectedMonitored: z.boolean(),
    expectedAuthorId: z.string().min(1),
    expectedAuthorMonitored: z.boolean(),
    monitored: z.boolean(),
  })
  .strict();

export const putBooksAuthorsByIdMonitoringParamsSchema = z.object({ id: z.string().min(1) });

export const putBooksAuthorsByIdMonitoringBodySchema = z
  .object({ expectedMonitored: z.boolean(), monitored: z.boolean() })
  .strict();

export const putBooksWorksByWorkIdEditionsByEditionIdMetadataBodySchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/);

export const requestSchema_f4e26f8c89 = z
  .string()
  .max(300)
  .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/.test(value))
  .transform((value) => value.trim())
  .refine((value) => value.length > 0);

export const requestSchema_ec29ef3386 = z.object({ id: z.string().uuid() }).strict();

export const postBooksBodySchema = z.object({
  olid: z.string().trim().min(1),
  title: z.string().trim().min(1).max(500),
  author: z.string().trim().min(1).max(300),
  firstPublishedYear: z.number().int().min(0).max(9999).nullable().optional(),
  formats: z
    .array(addFormatSchema)
    .max(4)
    .default([{ format: "epub", requirement: "required" }]),
});

export const getBooksSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(200),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

export const requestSchema_508b9c0dfd = z
  .string()
  .max(300)
  .refine((value) => !/[\u0000-\u001f\u007f-\u009f]/.test(value))
  .transform((value) => value.trim())
  .refine((value) => value.length > 0)
  .nullable();

export const postBooksWorksByWorkIdEditionsByEditionIdImportFulfillmentsByPlanIdRecoverBodySchema =
  z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export const postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelBodySchema =
  z.object({ format: formatSchema, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export const getBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationOperationsQuerySchema =
  z.object({ format: formatSchema }).strict();

export const postBooksWorksByWorkIdEditionsByEditionIdFilesByFileAssetIdOrganizationByPlanIdCancelParamsSchema =
  z.string().regex(/^book-rename-[a-f0-9]{64}$/);

export const putBooksWorksByWorkIdSeriesMetadataBodySchema = z
  .object({
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    changes: z
      .object({
        seriesName: z.string().min(1).max(1000).nullable(),
        seriesPosition: z.number().finite().nonnegative().nullable(),
      })
      .strict(),
  })
  .strict();

export const requestSchema_3e842f2ec7 = z.object({ workId: z.uuid() }).strict();

export const requestSchema_c0fd81cd4d = z
  .object({
    workId: z.string().uuid(),
    editionId: z.string().uuid(),
  })
  .strict();
