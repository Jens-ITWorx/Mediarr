/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_d40d57d657 = z.literal("selection").optional();

export const requestSchema_11576f04af = z.string().regex(/^[a-f0-9]{64}$/);

export const requestSchema_d29c64db00 = z
  .array(z.string().uuid())
  .max(500)
  .refine((ids) => new Set(ids).size === ids.length, "Track ids must be unique");

export const requestSchema_e824795b81 = z.object({
  albumId: z.string().uuid(),
  fileAssetId: z.string().uuid(),
});
