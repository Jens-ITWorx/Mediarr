/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const capacity = z.number().int().min(0).max(256);

export const resourceKey = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => !["__proto__", "constructor", "prototype"].includes(v));

export const workload = z
  .object({ priority: z.number().int().min(-1000).max(1000), concurrency: capacity.optional() })
  .strict();

export const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export const postResourcesImpactBodySchema = z.object({
  operation: z.string(),
  resourceClass: z.enum(["cpu", "disk", "net", "mixed"]).default("mixed"),
  workload: z.string().optional(),
  itemsDiscovered: z.number().int().optional(),
  alreadyPresent: z.number().int().optional(),
  representationsPerItem: z.number().int().optional(),
  avgItemBytes: z.number().optional(),
});

export const requestSchema_07875773e1 = z
  .record(resourceKey, capacity.nullable())
  .refine((v) => Object.keys(v).length <= 400, "At most 400 resource key changes")
  .optional();

export const requestSchema_19261b862e = z
  .object({
    cpu: capacity.nullable().optional(),
    disk: capacity.nullable().optional(),
    net: capacity.nullable().optional(),
    mixed: capacity.nullable().optional(),
  })
  .strict()
  .optional();

export const requestSchema_75271b2af6 = z
  .object({
    priority: workload.shape.priority.optional(),
    concurrency: capacity.nullable().optional(),
  })
  .strict();

export const requestSchema_64cade6ff2 = z
  .object({ promoteAfterSeconds: z.number().int().min(1).max(604800) })
  .strict();

export const requestSchema_ef568b248e = z
  .record(resourceKey, capacity)
  .refine((v) => Object.keys(v).length <= 200, "At most 200 resource keys");

export const requestSchema_47968063ea = z
  .object({
    cpu: capacity.optional(),
    disk: capacity.optional(),
    net: capacity.optional(),
    mixed: capacity.optional(),
  })
  .strict();

export const requestSchema_6a5b82db1c = z
  .object({ maxConcurrent: capacity.min(1), reservedInteractive: capacity })
  .strict();
