/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postMusicTransfersByTransferIdImportFulfillmentsByPlanIdContinueBodySchema = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const postMusicTransfersByTransferIdImportFulfillmentsByPlanIdRecoverParamsSchema = z.object(
  { transferId: z.string().uuid(), planId: z.string().uuid() }
);

export const getMusicTransfersByTransferIdImportFulfillmentsQuerySchema = z
  .object({
    offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit: z.coerce.number().int().min(1).max(25).default(25),
  })
  .strict();

export const getMusicTransfersByTransferIdImportFulfillmentsParamsSchema = z.object({
  transferId: z.string().uuid(),
});
