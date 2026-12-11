/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const params = z.object({ id: z.string(), externalId: z.string() });

export const putDownloadClientsByIdJobsByExternalIdSeedPolicyBodySchema = z.object({
  stopRatio: z.number().positive().nullable(),
  removeAtRatio: z.boolean().optional(),
});

export const putDownloadClientsByIdJobsByExternalIdMoveCompletedBodySchema = z.object({
  enabled: z.boolean(),
  path: z.string().nullable().optional(),
});

export const putDownloadClientsByIdJobsByExternalIdCategoryBodySchema = z.object({
  category: z.string().max(120).nullable(),
});

export const putDownloadClientsByIdJobsByExternalIdFilesBodySchema = z.object({
  priorities: z
    .array(
      z.object({
        index: z.number().int().min(0),
        priority: z.enum(["skip", "low", "normal", "high"]),
      })
    )
    .min(1)
    .max(2000),
});

export const getDownloadClientsByIdCapabilitiesParamsSchema = z.object({ id: z.string() });
