/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_d045401dd3 = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const requestSchema_78786171a4 = z
  .object({
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.enum(["tags", "mp3-tags"]).optional(),
  })
  .strict();

export const requestSchema_65ef193fd4 = z
  .object({
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    sort: z.enum(["default", "size-asc", "size-desc"]).default("default"),
  })
  .strict();

export const requestSchema_bdd56948bd = z.string().uuid();

export const requestSchema_f3ec023097 = z
  .object({
    albumId: z.string().uuid(),
    editionId: z.string().uuid(),
    trackId: z.string().uuid(),
  })
  .strict();
