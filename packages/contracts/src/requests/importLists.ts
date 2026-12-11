/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const filtersSchema = z
  .object({
    minYear: z.number().int().min(1000).max(9999).nullable().optional(),
    maxYear: z.number().int().min(1000).max(9999).nullable().optional(),
    titleContains: z.string().max(300).nullable().optional(),
    excludeTitleContains: z.string().max(300).nullable().optional(),
  })
  .refine(
    (filters) =>
      filters.minYear == null || filters.maxYear == null || filters.minYear <= filters.maxYear,
    "starting year must not exceed ending year"
  );

export const putImportListsByIdParamsSchema = z.object({ id: z.string() });

export const postImportListsExclusionsBodySchema = z.object({
  sourceId: z.string().nullable().optional(),
  title: z.string().min(1).max(300),
  year: z.number().int().nullable().optional(),
  externalKey: z.string().nullable().optional(),
  reason: z.string().min(1).max(300),
});

export const getImportListsByIdPreviewQuerySchema = z.object({
  refresh: z.enum(["0", "1"]).optional(),
});

export const putImportListsByIdBodySchema_6453 = z.array(z.string()).max(20).optional();

export const postImportListsBodySchema_b9c9 = z.string().nullable().optional();

export const putImportListsByIdBodySchema_90ab = z.number().int().min(15).max(10080).optional();

export const putImportListsByIdBodySchema_cd94 = z.boolean().optional();

export const putImportListsByIdBodySchema_9f3b = z.string().url().optional();

export const putImportListsByIdBodySchema = z.string().min(1).max(120).optional();

export const postImportListsBodySchema_e4a2 = z.boolean().default(true);

export const postImportListsBodySchema_b570 = z.array(z.string()).max(20).default([]);

export const postImportListsBodySchema_4dd1 = z.number().int().min(15).max(10080).default(360);

export const postImportListsBodySchema_e920 = z.string().url().nullable().optional();

export const postImportListsBodySchema_2bbb = z.string().min(1).max(60);

export const postImportListsBodySchema = z.string().min(1).max(120);
