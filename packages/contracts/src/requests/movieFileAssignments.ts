/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_0ed41eb68a = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    reviewMode: z.literal("selection").optional(),
    targetIds: z
      .array(z.string().min(1))
      .max(500)
      .refine((ids) => new Set(ids).size === ids.length, "Target ids must be unique"),
  })
  .strict();

export const requestSchema_8b506c216a = z.object({
  id: z.string().min(1),
  fileAssetId: z.string().min(1),
});
