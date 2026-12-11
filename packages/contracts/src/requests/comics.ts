/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postComicsLibraryScanBodySchema = z.object({ root: z.string().optional() }).optional();

export const postComicsArchiveConvertPlanBodySchema = z.object({
  path: z.string().min(1),
  targetPath: z.string().optional(),
});

export const getComicsSeriesByIdParamsSchema = z.object({ id: z.string() });

export const postComicsReadingListsImportCblBodySchema = z.object({ xml: z.string().min(1) });

export const deleteComicsReadingListsByIdBodySchema = z.string().regex(/^[a-f0-9]{64}$/);

export const deleteComicsReadingListsByIdQuerySchema = z.object({}).strict();

export const postComicsReadingListsByIdLifecycleBodySchema = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), archived: z.boolean() })
  .strict();

export const deleteComicsArcsByIdBodySchema = z
  .object({ confirmationName: z.string().min(1).max(200) })
  .strict();

export const requestSchema_ec29ef3386 = z.object({ id: z.string().uuid() }).strict();

export const postComicsSeriesByIdIssuesBodySchema = z.object({
  issueIdentifier: z.string().min(1),
  title: z.string().optional(),
  coverDate: z.string().optional(),
});

export const putComicsSeriesByIdMonitoredBodySchema = z.object({ monitored: z.boolean() });

export const getComicsSeriesByIdIssuesByIssueIdParamsSchema = z.object({
  id: z.string(),
  issueId: z.string(),
});

export const postComicsSeriesBodySchema = z
  .object({
    title: z.string().min(1).max(200),
    publisher: z.string().optional(),
    startYear: z.number().int().optional(),
    monitored: z.boolean().optional(),
    comicVineId: z
      .string()
      .regex(/^4050-[1-9][0-9]{0,9}$/)
      .optional(),
  })
  .strict();

export const postComicsVolumeSearchBodySchema = z
  .object({ query: z.string().trim().min(2).max(120) })
  .strict();

export const putComicsSettingsBodySchema = z.object({ writeComicInfo: z.boolean() }).strict();

export const requestSchema_c3d1105dbf = z.literal("descriptor");

export const requestSchema_7110acfa6c = z
  .object({
    kind: z.literal("issue"),
    issueId: z.string().uuid(),
    expectedIssueRevision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const requestSchema_e2d89409de = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const requestSchema_8f84baaffb = z.literal("existing");

export const requestSchema_9e739a8813 = z.enum(["active", "archived", "all"]).default("active");
