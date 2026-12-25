/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const deletePodcastsByIdEpisodesByEpisodeIdFileBodySchema = z
  .object({
    expectedFileAssetId: z.string().min(1).max(200).optional(),
    /** replace with the feed's revised enclosure: recycle, keep monitoring, no tombstone */
    replaceWithRevision: z.boolean().optional(),
  })
  .nullish();

export const requestSchema_3ac039cd62 = z.boolean();

export const postPodcastsByIdEpisodesByEpisodeIdSkipBodySchema = z.object({
  skip: z.boolean().default(true),
});

/** Publish one downloaded episode to an Audiobookshelf podcast library. */
export const postPodcastsByIdEpisodesByEpisodeIdPublishBodySchema = z.object({
  integrationId: z.string().min(1).max(200),
});

export const putTranscriptionSettingsBodySchema = z.object({
  // credentials never live in the URL (an optional key comes from WHISPER_API_KEY)
  endpoint: z
    .string()
    .url()
    .max(500)
    .regex(/^https?:\/\/[^/@]+(\/|$)/, "use a URL without embedded credentials")
    .nullable(),
  model: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[\w.:/-]+$/)
    .default("whisper-1"),
});

export const getPodcastsByIdEpisodesByEpisodeIdParamsSchema = z.string().min(1).max(200);

export const requestSchema_70714b44c3 = z.object({ id: z.string(), episodeId: z.string() });

export const postPodcastsByIdBackfillBodySchema = z
  .object({
    newest: z.number().int().positive().max(1000).optional(),
    /** OM080: fetch every episode published on or after this date ("this year"). */
    since: z.iso.date().optional(),
  })
  .refine((body) => body.newest === undefined || body.since === undefined, "Choose newest or since, not both");

export const patchPodcastsByIdBodySchema = z.boolean().optional();

export const patchPodcastsByIdBodySchema_0407 = z.string().min(1).nullable().optional();

export const patchPodcastsByIdBodySchema_4c78 = z
  .number()
  .int()
  .positive()
  .max(36_500)
  .nullable()
  .optional();

export const postPodcastsBodySchema = z.number().int().positive().nullable().optional();

export const requestSchema_894f1ca624 = z.object({
  filter: z.enum(["all", "downloaded", "wanted", "skipped", "failed", "extras"]).default("all"),
  sort: z.enum(["newest", "oldest", "size-asc", "size-desc"]).default("newest"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const requestSchema_dc96876a22 = z.object({ id: z.string() });

export const postPodcastsBodySchema_e4a2 = z.boolean().default(true);

export const postPodcastsBodySchema_ef1d = z.number().int().positive().max(1000).optional();

export const postPodcastsBodySchema_9631 = z.boolean().default(false);

export const postPodcastsPreviewBodySchema = z.string().url();

export const requestSchema_fa226a6cfe = z
  .object({ username: z.string().min(1), password: z.string() })
  .nullable()
  .optional();

export const getPodcastsSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(120),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
