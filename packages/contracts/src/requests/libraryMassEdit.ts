/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const tagId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const requestSchema_e5987c16b3 = z
  .record(z.string().uuid(), z.string().regex(/^[0-9a-f]{64}$/))
  .optional();

export const requestSchema_0ab4454911 = z
  .object({
    add: z.array(tagId).max(50).default([]),
    remove: z.array(tagId).max(50).default([]),
  })
  .strict()
  .refine((v) => v.add.length + v.remove.length > 0, { message: "Choose tags to change" })
  .refine((v) => !v.add.some((id) => v.remove.includes(id)), {
    message: "A tag cannot be added and removed at once",
  })
  .optional();

export const requestSchema_c49fd0b62a = z
  .object({
    representationProfileId: z.string().uuid().nullable(),
    expectedRepresentationProfileUpdatedAt: z.string().min(1).max(64).optional(),
  })
  .strict()
  .refine((v) => !v.representationProfileId || v.expectedRepresentationProfileUpdatedAt, {
    message: "Review the current representation setup before assigning it",
  })
  .optional();

export const requestSchema_dae85d9631 = z.boolean().default(false);

export const requestSchema_bdd56948bd = z.string().uuid();

export const requestSchema_b8eba81f2c = z.enum(["movie", "series"]);
