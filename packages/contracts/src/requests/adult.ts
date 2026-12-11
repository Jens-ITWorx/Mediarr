/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postPerformersBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    disambiguation: z.string().trim().max(200).nullable().optional(),
    aliases: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  })
  .strict();

export const requestSchema_36395cfef2 = z
  .object({
    // review: new scenes wait in the monitor review queue; auto_future: they are searched
    mode: z.enum(["auto_future", "review"]).default("auto_future"),
    includeBackCatalogue: z.boolean().default(false),
  })
  .strict();

export const postStashdbScenesBodySchema = z
  .object({ stashdbId: z.string().trim().min(1).max(100), monitored: z.boolean().default(true) })
  .strict();

export const getStashdbSearchQuerySchema = z
  .object({
    type: z.enum(["scene", "performer", "studio"]),
    q: z.string().trim().min(2).max(200),
  })
  .strict();

export const postStudiosBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    parentIdentityId: z.string().uuid().nullable().optional(),
    url: z.string().url().startsWith("https://").max(500).nullable().optional(),
  })
  .strict();

export const deleteItemsByIdFileQuerySchema = z
  .object({ stopMonitoring: z.enum(["true", "false"]).default("false") })
  .strict();

export const putItemsByIdMonitoredBodySchema = z.object({ monitored: z.boolean() }).strict();

export const postItemsBodySchema = z
  .object({
    kind: z.enum(["scene", "movie"]),
    title: z.string().trim().min(1).max(500),
    studioIdentityId: z.string().uuid().nullable().optional(),
    releaseDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    code: z.string().trim().max(100).nullable().optional(),
    details: z.string().max(5000).nullable().optional(),
    durationSeconds: z.number().int().min(0).max(86_400).nullable().optional(),
    performers: z
      .array(
        z
          .object({
            identityId: z.string().uuid(),
            asName: z.string().trim().max(200).nullable().optional(),
          })
          .strict()
      )
      .max(50)
      .optional(),
    monitored: z.boolean().default(true),
  })
  .strict();

export const getItemsQuerySchema = z
  .object({
    kind: z.enum(["scene", "movie"]).optional(),
    studio: z.string().uuid().optional(),
    performer: z.string().uuid().optional(),
    wanted: z.enum(["true", "false"]).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const requestSchema_ec29ef3386 = z.object({ id: z.string().uuid() }).strict();

export const putSettingsBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    // REDACTED keeps the stored key; "" clears it
    stashdbApiKey: z.string().max(500).optional(),
  })
  .strict();
