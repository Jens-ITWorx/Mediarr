/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_49449c28fe = z.object({}).strict();

export const requestSchema_efbdc44556 = z
  .object({ albumId: z.string().uuid(), representationId: z.string().uuid() })
  .strict();
