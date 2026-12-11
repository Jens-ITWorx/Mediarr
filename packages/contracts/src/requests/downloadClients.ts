/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const idParams = z.object({ id: z.string().min(1) });

export const nullableText = z.string().nullable();

export const nullablePort = z.number().int().min(1).max(65_535).nullable();

export const prepareDelugeReplacementBody = z.strictObject({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  host: z.string().trim().toLowerCase().max(253).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
  port: z.number().int().min(1).max(65_535),
  password: z.string().min(1).max(512),
  directory: z.string().trim().min(1).max(2048),
});

export const pathMappingSchema = z
  .object({
    remotePrefix: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine((value) => !value.includes("\0")),
    localPrefix: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine((value) => !value.includes("\0")),
  })
  .strict();

export const settingsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(pathMappingSchema).max(16)])
);

export const createBody = z.object({
  kind: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  priority: z.number().int().default(0),
  host: nullableText.optional(),
  port: nullablePort.optional(),
  useSsl: z.boolean().default(false),
  urlBase: nullableText.optional(),
  username: nullableText.optional(),
  password: nullableText.optional(),
  apiKey: nullableText.optional(),
  category: nullableText.optional(),
  settings: settingsSchema.default({}),
});

export const updateBody = z.object({
  kind: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().optional(),
  host: nullableText.optional(),
  port: nullablePort.optional(),
  useSsl: z.boolean().optional(),
  urlBase: nullableText.optional(),
  username: nullableText.optional(),
  password: nullableText.optional(),
  apiKey: nullableText.optional(),
  category: nullableText.optional(),
  settings: settingsSchema.optional(),
});

export const observedQuerySchema = z.object({
  clientId: z.string().optional(),
  state: z.enum(["all", "queued", "downloading", "paused", "completed", "failed"]).default("all"),
  ownership: z.enum(["all", "mediarr", "donor", "unknown"]).default("all"),
  includeGone: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  offset: z.coerce.number().int().min(0).default(0),
  sort: z.enum(["recent", "size"]).default("recent"),
  order: z.enum(["asc", "desc"]).default("desc"),
});

export const postDownloadClientsByIdCredentialsBodySchema = z
  .object({
    username: z.string().max(256).nullable().optional(),
    password: z.string().max(4096).nullable().optional(),
    apiKey: z.string().max(4096).nullable().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, "Provide at least one credential field");

export const getDownloadClientsByIdDisableUnusedParamsSchema = z.object({ id: z.string().uuid() });

export const postDownloadClientsByIdDisableDuplicateBodySchema = z
  .object({ keepId: z.string().uuid() })
  .strict();

export const postDownloadClientsByIdDisableUnusedBodySchema = z
  .object({ expectedRevision: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();
