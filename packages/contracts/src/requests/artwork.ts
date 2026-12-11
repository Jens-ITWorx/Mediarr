/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getArtworkByKindByIdParamsSchema = z.object({
  kind: z.enum(["poster", "backdrop"]),
  id: z.string().min(1).max(128),
});

export const getArtworkSearchByTokenParamsSchema = z.object({ token: z.string().uuid() });
