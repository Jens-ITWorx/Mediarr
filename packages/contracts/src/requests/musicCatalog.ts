/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getMusicArtistsByIdCatalogQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(10000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});

export const postMusicArtistsByIdSourceLinkBodySchema_9006 = z.literal(true);

export const postMusicArtistsByIdSourceLinkBodySchema = z.string().regex(/^[0-9a-f]{64}$/);

export const requestSchema_c550773219 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());

export const requestSchema_28b5b12598 = z.object({ id: z.string().uuid() });
