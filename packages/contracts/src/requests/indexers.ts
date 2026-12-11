/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const protocolSchema = z.enum(["torznab", "newznab", "rss", "definition"]);

export const releaseProtocolSchema = z.enum(["torrent", "usenet"]);

export const nullablePositiveInt = z.number().int().positive().nullable();

export const nullableNonNegativeInt = z.number().int().min(0).nullable();

export const nullableNonNegativeNumber = z.number().min(0).nullable();

const requestTimeoutMsSchema = z.number().int().min(1000).max(120_000);
const settingsSchema = z.record(z.string(), z.string()).superRefine((settings, context) => {
  const value = settings["mediarrRequestTimeoutMs"];
  if (value !== undefined && (!/^\d+$/.test(value) || !requestTimeoutMsSchema.safeParse(Number(value)).success)) {
    context.addIssue({ code: "custom", path: ["mediarrRequestTimeoutMs"], message: "Request timeout must be between 1000 and 120000 milliseconds" });
  }
});

export const proxyInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("flaresolverr"),
    url: z
      .string()
      .url()
      .max(2000)
      .regex(/^https?:\/\//i, "FlareSolverr URL must be http(s)"),
    acknowledgeRisk: z.boolean().optional(),
  }),
]);

/** ST045: the media domains an indexer is switched off for; omitted/empty = on for every domain. */
export const indexerDomainSchema = z.enum(["movie", "series", "music", "audiobook", "book", "comic"]);
export const disabledDomainsSchema = z.array(indexerDomainSchema).max(6);

export const indexerInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  protocol: protocolSchema,
  releaseProtocol: releaseProtocolSchema.optional(),
  url: z.string().url(),
  apiKey: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().default(0),
  categories: z.array(z.number().int().min(0)).default([]),
  disabledDomains: disabledDomainsSchema.default([]),
  definitionId: z.string().trim().min(1).optional(),
  settings: settingsSchema.default({}),
  requestTimeoutMs: requestTimeoutMsSchema.optional(),
  requestDelayMs: z.number().int().positive().optional(),
  rateLimitPerHour: z.number().int().positive().optional(),
  queryLimitPerDay: z.number().int().positive().optional(),
  grabLimitPerDay: z.number().int().positive().optional(),
  minimumSeeders: z.number().int().min(0).optional(),
  seedRatio: z.number().min(0).optional(),
  seedTimeMinutes: z.number().int().min(0).optional(),
  proxy: proxyInputSchema.optional(),
});

export const indexerUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  protocol: protocolSchema.optional(),
  releaseProtocol: releaseProtocolSchema.nullable().optional(),
  url: z.string().url().optional(),
  apiKey: z.string().min(1).nullable().optional(),
  enabled: z.boolean().optional(),
  /** ST051: with `enabled: false`, switch the indexer on again after this many hours (max 30 days). */
  disableForHours: z.number().int().min(1).max(720).optional(),
  priority: z.number().int().optional(),
  categories: z.array(z.number().int().min(0)).optional(),
  disabledDomains: disabledDomainsSchema.optional(),
  definitionId: z.string().trim().min(1).nullable().optional(),
  settings: settingsSchema.optional(),
  requestTimeoutMs: requestTimeoutMsSchema.nullable().optional(),
  requestDelayMs: nullablePositiveInt.optional(),
  rateLimitPerHour: nullablePositiveInt.optional(),
  queryLimitPerDay: nullablePositiveInt.optional(),
  grabLimitPerDay: nullablePositiveInt.optional(),
  minimumSeeders: nullableNonNegativeInt.optional(),
  seedRatio: nullableNonNegativeNumber.optional(),
  seedTimeMinutes: nullableNonNegativeInt.optional(),
  proxy: proxyInputSchema.nullable().optional(),
});

export const getSearchAttemptsQuerySchema = z.object({
  resourceRef: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const deleteIndexersDefinitionsByIdParamsSchema = z.object({
  id: z.string().min(1).max(200),
});

export const postIndexersDefinitionsFetchBodySchema = z.object({
  url: z
    .string()
    .url()
    .max(2000)
    .regex(/^https?:\/\//),
});

export const postIndexersDefinitionsImportBodySchema = z.object({
  yaml: z.string().min(1),
  sourceUrl: z.string().url().optional(),
});

export const postIndexersByIdTestParamsSchema = z.object({ id: z.string() });

export const postIndexersTestAllBodySchema = z
  .object({ concurrency: z.number().int().min(1).max(8).default(3) })
  .optional();

export const putIndexersByIdParamsSchema = z.object({ id: z.string().min(1) });

export const getIndexersQuerySchema = z.object({
  state: z
    .enum(["all", "untested", "healthy", "degraded", "rate_limited", "failed", "disabled"])
    .default("all"),
  sort: z.enum(["name", "state", "priority", "lastSuccess"]).default("name"),
});
