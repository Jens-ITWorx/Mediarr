/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const transitionBody = z.object({
  reportId: z.string().uuid(),
  expectedVersion: z.number().int().min(0),
});

export const requestSchema_97dafcb7f2 = z
  .object({
    resourceRef: z
      .string()
      .regex(/^(?:(?:movie|episode):[0-9a-f-]{36}|season:[0-9a-f-]{36}:\d{1,4})$/),
    representationSlot: z.string().min(1).max(150),
    skipFailedGrabId: z.string().uuid().optional(),
  })
  .strict();

export const getMigrationTakeoverResourcesQuerySchema_3c32 = z
  .enum(["0", "1", "multi"])
  .default("0");

export const getMigrationTakeoverResourcesQuerySchema_08ab = z.string().max(1200).optional();

export const getMigrationTakeoverResourcesQuerySchema = z.string().max(160).optional();

export const requestSchema_30b5d3cf8a = z.enum(["observe", "shadow", "partial", "full"]);

export const requestSchema_e428872b14 = z.string().min(1).max(100);

export const requestSchema_c580ca320a = z.array(z.string().uuid()).min(1).max(30);

export const requestSchema_2b53c247bf = z
  .union([z.literal(1), z.literal(2), z.literal(3)])
  .optional();

export const requestSchema_3ac039cd62 = z.boolean();

export const requestSchema_be51e37d8d = z.string().max(150);

export const requestSchema_a8e2e331b8 = z.array(z.string().uuid()).max(30);
