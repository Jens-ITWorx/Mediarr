/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const getGamesByIdParamsSchema = z.object({ id: z.string().uuid() });

export const getGamesQuerySchema = z.object({
  query: z.string().trim().max(200).optional(),
  platform: z.string().optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  sort: z.literal("size").optional(),
  order: z.enum(["asc", "desc"]).optional(),
});

export const postGamesByIdArtworkBodySchema = z.object({ reviewToken: z.string().uuid() }).strict();

export const postGamesByIdArtworkSearchBodySchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\x00-\x1f]+$/),
  })
  .strict();

export const putGamesMetadataCredentialsBodySchema = z
  .object({
    clientId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9]+$/)
      .min(1)
      .max(200),
    clientSecret: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .min(1)
      .max(512),
  })
  .strict();

export const requestSchema_ec29ef3386 = z.object({ id: z.string().uuid() }).strict();
