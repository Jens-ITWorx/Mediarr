/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_d045401dd3 = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

export const requestSchema_bdd56948bd = z.string().uuid();

export const requestSchema_34828ac332 = z.object({ albumId: z.string().uuid() }).strict();
