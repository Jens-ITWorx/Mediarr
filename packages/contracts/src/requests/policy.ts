/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const conditionSchema = z.object({
  path: z.string(),
  op: z.enum(["eq", "ne", "gt", "gte", "lt", "lte", "in", "nin", "contains", "exists"]),
  value: z.unknown().optional(),
});

export const descriptorSchema = z.object({
  domain: z.string(),
  libraryId: z.string().nullable().optional(),
  sourceId: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  entityId: z.string().nullable().optional(),
  editionId: z.string().nullable().optional(),
  representationId: z.string().nullable().optional(),
});

export const postPolicyBulkBodySchema = z.record(z.string(), z.unknown());

export const postPolicyTemplatesBodySchema = z.object({
  name: z.string().min(1),
  domain: z.string().nullable().optional(),
  fields: z.record(z.string(), z.unknown()),
});

export const getPolicyTemplatesQuerySchema = z.object({ domain: z.string().optional() });

export const putPolicyByScopeTypeByScopeIdParamsSchema = z.string();

export const putPolicyByScopeTypeByScopeIdBodySchema = z.object({
  fields: z.record(z.string(), z.unknown()),
  conditions: z.array(conditionSchema).optional(),
  priority: z.number().optional(),
  note: z.string().optional(),
});

export const postPolicyEffectiveBodySchema = z.record(z.string(), z.unknown()).optional();

export const requestSchema_3dfd6b308d = z.number().optional();

export const requestSchema_3ee73d12a5 = z.array(conditionSchema).optional();

export const requestSchema_e3337a3039 = z.string().nullable();
