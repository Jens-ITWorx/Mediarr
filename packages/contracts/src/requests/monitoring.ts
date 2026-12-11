/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postMonitorItemsByItemIdDecisionBodySchema = z.object({
  decision: z.enum(["accept", "ignore"]),
});

export const postMonitorItemsByItemIdDecisionParamsSchema = z.object({ itemId: z.string() });

export const getMonitorSourcesByIdItemsQuerySchema = z.object({
  state: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const postMonitorSourcesByIdPauseParamsSchema = z.object({ id: z.string() });

export const postMonitorSourcesByIdBackfillBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("newest"), count: z.number().int().min(1).max(10_000) }),
  z.object({ kind: z.literal("since"), date: z.string() }),
  z.object({ kind: z.literal("all") }),
]);

export const postMonitorSourcesByIdPauseBodySchema = z.object({ paused: z.boolean() });

export const postMonitorSourcesBodySchema_cd94 = z.boolean().optional();

export const postMonitorSourcesBodySchema_cd5a = z.number().int().min(60).max(86_400).optional();

export const postMonitorSourcesBodySchema_d8f6 = z.record(z.string(), z.unknown()).optional();

export const postMonitorSourcesBodySchema_b9c9 = z.string().nullable().optional();

export const postMonitorSourcesBodySchema_a45b = z.string().min(1).max(120);

export const postMonitorSourcesBodySchema = z.string().min(1);

export const getMonitorSourcesQuerySchema = z.object({ kind: z.string().optional() });
