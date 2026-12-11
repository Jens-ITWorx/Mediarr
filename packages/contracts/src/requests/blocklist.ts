/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const deleteBlocklistByIdParamsSchema = z
  .object({ id: z.string().regex(/^(grab|manual):[^\s/]{1,100}$/) })
  .strict();

export const requestSchema_1711b84ae5 = z.string().trim().max(500).optional();

export const requestSchema_3793e6b9a0 = z.string().trim().min(1).max(500);

export const requestSchema_7f57c15016 = z
  .object({
    grabId: z.string().min(1).max(100),
    reason: z.string().trim().max(500).optional(),
    /** OP088: a temporary block ("30 days"); absent = until removed */
    expiresInDays: z.number().int().min(1).max(365).optional(),
  })
  .strict();
