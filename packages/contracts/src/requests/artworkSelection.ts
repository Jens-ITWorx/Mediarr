/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const params = z
  .object({ domain: z.enum(["movie", "series", "audiobook", "book"]), id: z.string().uuid() })
  .strict();

export const query = z.object({ kind: z.enum(["poster", "backdrop"]).default("poster") }).strict();

export const body = z
  .object({
    reviewToken: z.string().uuid(),
    expectedSourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
    replaceLocked: z.boolean().optional(),
  })
  .strict();
