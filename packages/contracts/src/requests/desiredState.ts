/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const formatSchema = z.object({
  name: z.string().min(1).max(200),
  spec: z.unknown(),
  mediaDomains: z.array(z.string()).nullable().optional(),
  trashId: z.string().nullable().optional(),
});

export const definitionsSchema = z.object({
  revision: z.string().max(200).nullable().optional(),
  formats: z.array(formatSchema).max(2000).optional(),
  trashFormats: z.array(z.unknown()).max(2000).optional(),
});

export const putPolicyDesiredStateByNameModeParamsSchema = z.object({ name: z.string() });

export const putPolicyDesiredStateByNameModeBodySchema = z.object({
  mode: z.enum(["managed", "override", "ignored"]),
  reason: z.string().max(300).nullable().optional(),
});

export const putPolicySourcesByIdPinParamsSchema = z.object({ id: z.string() });

export const putPolicySourcesByIdPinBodySchema = z.object({
  revision: z.string().max(200).nullable(),
});

export const postPolicySourcesBodySchema = z.object({
  name: z.string().min(1).max(120),
  url: z.string().url().nullable().optional(),
  pinnedRevision: z.string().max(200).nullable().optional(),
  autoAdopt: z.boolean().default(false),
});
