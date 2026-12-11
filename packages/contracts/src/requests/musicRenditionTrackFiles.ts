/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_49449c28fe = z.object({}).strict();

export const requestSchema_2dc56b0fc5 = z
  .object({ editionId: z.string().uuid(), fileAssetId: z.string().uuid() })
  .strict();

export const requestSchema_e2817aa849 = z
  .object({
    albumId: z.string().uuid(),
    representationId: z.string().uuid(),
    trackId: z.string().uuid(),
  })
  .strict();
