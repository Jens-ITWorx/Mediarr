/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postExclusionsByIdClearParamsSchema = z.object({ id: z.string().min(1) });

export const getExclusionsQuerySchema = z
  .object({
    domain: z.string().trim().max(40).optional(),
    includeCleared: z.coerce.boolean().default(false),
    limit: z.coerce.number().int().min(1).max(500).default(200),
  })
  .strict();

export const requestSchema_bcc48e0c9a = z.string().trim().max(2000).nullable().optional();

export const requestSchema_3793e6b9a0 = z.string().trim().min(1).max(500);

export const requestSchema_7a8a29c7d0 = z.string().trim().min(1).max(300);

export const requestSchema_a6b1324440 = z.string().trim().max(100).nullable().optional();

export const requestSchema_178f86ca78 = z.string().trim().max(300).nullable().optional();

export const requestSchema_79580872d2 = z.string().trim().max(40).nullable().optional();
