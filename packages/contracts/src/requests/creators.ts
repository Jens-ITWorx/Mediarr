/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const filterSchema = z
  .object({
    titleIncludes: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    titleExcludes: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    minDurationSeconds: z.number().int().min(0).max(604800).optional(),
    maxDurationSeconds: z.number().int().min(1).max(604800).optional(),
    typeExcludes: z
      .array(
        z.enum(["video", "short", "livestream", "vod", "premiere", "audio", "clip", "unknown"])
      )
      .max(8)
      .optional(),
    sinceDate: z.iso.date().optional(),
    tagsInclude: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    tagsExclude: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    minHeight: z.number().int().min(144).max(4320).optional(),
    requireHdr: z.boolean().optional(),
    videoCodecs: z
      .array(z.enum(["av01", "vp9", "vp09", "avc1", "hev1", "hvc1"]))
      .max(6)
      .optional(),
    language: z
      .string()
      .regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/)
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.minDurationSeconds === undefined ||
      v.maxDurationSeconds === undefined ||
      v.minDurationSeconds <= v.maxDurationSeconds,
    "Minimum duration must not exceed maximum duration"
  );

export const historySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("future-only") }),
  z.object({ kind: z.literal("review") }),
  z.object({ kind: z.literal("newest"), count: z.number().int().min(1).max(10000) }),
  z.object({ kind: z.literal("since"), sinceDate: z.iso.date() }),
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("filtered") }),
]);

export const policySchema = z
  .object({
    futureMode: z.enum(["discover", "review", "auto", "auto-filtered", "paused"]).default("review"),
    initialHistory: historySchema.default({ kind: "future-only" }),
    representation: z.enum(["archive", "compat", "audio"]).default("archive"),
    filter: filterSchema.default({}),
    upgrades: z.enum(["off", "on"]).default("off"),
    retention: z
      .object({
        keepLatest: z.number().int().min(1).max(100000).nullable(),
        maxAgeDays: z.number().int().min(1).max(36500).nullable(),
      })
      .optional(),
    liveArchival: z.enum(["final-vod", "record"]).optional(),
    /** OM120: subtitles and description file per source; chapters are always kept. */
    extras: z.object({ subtitles: z.boolean(), description: z.boolean() }).strict().optional(),
  })
  .refine(
    (v) =>
      (v.futureMode !== "auto-filtered" && v.initialHistory.kind !== "filtered") ||
      Object.values(v.filter).some((x) => (Array.isArray(x) ? x.length > 0 : x !== undefined)),
    "Filtered monitoring requires at least one filter"
  );

export const postCreatorMediaByIdAcquireBodySchema = z
  .object({
    representation: z.enum(["archive", "compat", "audio"]).optional(),
    resetFailure: z.boolean().optional(),
  })
  .optional();

export const getCreatorsSourcesByIdItemsParamsSchema = z.object({ id: z.string() });

export const postCreatorMediaBodySchema = z.object({
  url: z.string().min(3),
  representation: z.string().default("archive"),
});

export const postCreatorsSubscribeBodySchema = z.object({
  url: z.string().min(3),
  contentKinds: z.record(z.string(), z.enum(["auto", "review", "ignore"])).optional(),
});

export const getCreatorsSourcesByIdItemsQuerySchema = z.object({
  state: z.enum(["review", "skipped", "discovered"]).optional(),
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  sort: z.enum(["newest", "size-asc", "size-desc"]).default("newest"),
});

export const putCreatorsExtractorUpdatesSettingsBodySchema = z
  .object({ autoUpdate: z.boolean() })
  .strict();
