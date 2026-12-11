/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_eaf261e132 = z
  .object({ revision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const requestSchema_28b5b12598 = z.object({ id: z.string().uuid() });

export const requestSchema_81aec4c4f0 = z
  .object({
    scanJobId: z.string().uuid(),
    canonicalAssetId: z.string().uuid(),
    duplicateAssetId: z.string().uuid(),
  })
  .strict();

export const requestSchema_6bcea57fde = z
  .object({ continueJobId: z.string().uuid().optional() })
  .strict();

export const requestSchema_49449c28fe = z.object({}).strict();
