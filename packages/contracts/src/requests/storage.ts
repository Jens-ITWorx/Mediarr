/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getStorageDiagnosePairQuerySchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  preferHardlink: z.coerce.boolean().default(true),
});

export const getStorageProbeQuerySchema = z.object({ path: z.string().min(1) });

export const putStorageTiersBodySchema = z.object({
  device: z.string().min(1).max(200),
  tier: z.enum(["hot", "cold"]).nullable(),
});

export const putStorageRecycleAutoPurgeBodySchema = z.object({
  enabled: z.boolean(),
  days: z.number().int().min(1).max(3650),
});
