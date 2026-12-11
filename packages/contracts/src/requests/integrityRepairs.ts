/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const classIdSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9.-]+$/);

export const planBodySchema = z
  .object({ findingClass: classIdSchema, target: z.record(z.string(), z.unknown()) })
  .strict();

export const planIdSchema = z.object({ id: z.string().uuid() }).strict();

export const executeBodySchema = z
  .object({
    token: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    reviewed: z.literal(true),
  })
  .strict();

export const requestSchema_ef300c0ff0 = z
  .object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
  .strict();

export const requestSchema_1f35e3f61c = z.object({ findingClass: classIdSchema }).strict();
