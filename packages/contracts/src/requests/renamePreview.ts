/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const querySchema = z.object({
  resourceRef: z
    .string()
    // Adult refs stay lowercase-prefixed, so the `adult-` privacy test always classifies them.
    .regex(/^(?:(?:movie|series|album):[^:]+|adult-(?:scene|movie):[0-9a-fA-F-]{36})$/),
});

export const getLibraryIntegrityNamingDriftQuerySchema = z
  .object({
    cursor: z
      .string()
      .regex(/^(movie|series):[0-9a-f-]{36}$/)
      .optional(),
  })
  .strict();

export const requestSchema_1034bc99f5 = z
  .object({ planId: z.string().regex(/^rename-[a-f0-9]{64}$/) })
  .strict();

export const requestSchema_11576f04af = z.string().regex(/^[a-f0-9]{64}$/);

export const requestSchema_05cd5a9eb8 = z.string().min(1);
