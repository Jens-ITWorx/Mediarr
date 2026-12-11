/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getOwnershipPhysicalByIdParamsSchema = z.object({ id: z.string() });

export const postOwnershipFindingsBodySchema = z.object({
  roots: z.array(z.string()).max(32).default([]),
  refresh: z.boolean().optional(),
});

export const postOwnershipPlanDeletionBodySchema = z.string();

export const postOwnershipReconcileBodySchema_275a = z.string().optional();

export const postOwnershipReconcileBodySchema = z.boolean().default(false);

export const requestSchema_114b13e55b = z.object({
  clientId: z.string(),
  hash: z.string(),
  name: z.string(),
  savePath: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  state: z.string().nullable().optional(),
  progress: z.number().nullable().optional(),
  tracker: z.string().nullable().optional(),
  ratio: z.number().nullable().optional(),
  seedTimeSeconds: z.number().nullable().optional(),
  seedContract: z
    .object({
      minRatio: z.number().optional(),
      minSeedTimeSeconds: z.number().optional(),
      trackerRequired: z.boolean().optional(),
    })
    .nullable()
    .optional(),
  mediarrRef: z.string().nullable().optional(),
  content: z.array(z.object({ relPath: z.string(), absPath: z.string(), sizeBytes: z.number() })),
});
