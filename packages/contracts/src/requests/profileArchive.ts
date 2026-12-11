/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postPolicyProfilesByIdArchiveBodySchema = z
  .object({ archived: z.boolean(), expectedUpdatedAt: z.string().datetime(), operationId: z.string().uuid().optional() })
  .strict();

export const postPolicyProfilesByIdArchiveParamsSchema = z.object({ id: z.string().uuid() });

/** Exact receipt for reviewed callers; legacy callers retain their original response. */
export const profileArchiveReceiptSchema = z.object({
  id: z.string().uuid(), archivedAt: z.string().datetime().nullable(), updatedAt: z.string().datetime(),
  operationId: z.string().uuid(), archived: z.boolean(), reviewedUpdatedAt: z.string().datetime(),
}).strict().refine(value => value.archived === (value.archivedAt !== null) && Date.parse(value.updatedAt) >= Date.parse(value.reviewedUpdatedAt), "Incoherent archive receipt");
