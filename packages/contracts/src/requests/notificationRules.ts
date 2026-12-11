/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_28b5b12598 = z.object({ id: z.string().uuid() });

export const getNotificationsDeliveriesQuerySchema = z
  .object({
    status: z.enum(["pending", "delivering", "delivered", "dead"]).optional(),
    kind: z.string().min(1).max(64).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

export const putNotificationsRulesByIdParamsSchema = z.object({ id: z.string() });

export const requestSchema_522cdbcd94 = z.boolean().optional();

export const requestSchema_8d68ff2ecb = z.number().int().min(0).max(86_400).optional();

export const requestSchema_84ad770a7e = z.array(z.string().max(40)).max(20).optional();

export const requestSchema_050e868f8c = z.number().int().min(0).max(10_000).optional();

export const requestSchema_fa44db339b = z.string().min(1).max(120).optional();

export const requestSchema_dae85d9631 = z.boolean().default(false);

export const requestSchema_752b1fdfca = z.number().int().min(0).max(86_400).default(300);

export const requestSchema_bc39bbe4a2 = z.boolean().default(true);

export const requestSchema_c1a60a6962 = z.array(z.string().max(40)).max(20).default([]);

export const requestSchema_4a3b3e6598 = z.number().int().min(0).max(10_000).default(100);

export const requestSchema_a45e49a45b = z.string().min(1).max(120);

export const requestSchema_05cd5a9eb8 = z.string().min(1);
