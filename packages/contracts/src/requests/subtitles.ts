/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const artifactId = z.string().uuid();

export const artifactQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(200),
  mediaFileAssetId: z.string().uuid().optional(),
});

export const MAX_TARGET_FILE_OFFSET = 1_000_000;

export const MAX_TARGET_OFFSET = 63;

export const targetsQuery = artifactQuery.extend({
  profileId: z.string().uuid().optional(),
  fileOffset: z.coerce.number().int().min(0).max(MAX_TARGET_FILE_OFFSET).default(0),
  targetOffset: z.coerce.number().int().min(0).max(MAX_TARGET_OFFSET).default(0),
  q: z.string().trim().max(200).default(""),
});

export const inventoryQuery = artifactQuery.extend({
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  q: z.string().trim().max(200).default(""),
});

export const extractBody = z.object({ artifactId }).strict();

export const subtitleLanguage = z
  .string()
  .trim()
  .regex(/^[a-z0-9]{2,8}(?:-[a-z0-9]{2,8})?$/i, "Language must be a safe BCP-47-like tag");

export const subtitleFlagMode = z.enum(["no", "also", "only"]);

export const translationProviderId = z.string().uuid();

export const translationProviderName = z.string().trim().min(1).max(80);

export const translationProviderUrl = z.string().trim().min(1).max(2_048);

export const translationProviderApiKey = z.string().max(1_024);

export const translationProviderCreateBody = z
  .object({
    name: translationProviderName,
    baseUrl: translationProviderUrl,
    apiKey: translationProviderApiKey.optional(),
    enabled: z.boolean().default(true),
    priority: z.number().int().min(0).max(1_000).default(0),
  })
  .strict();

export const translationProviderUpdateBody = z
  .object({
    name: translationProviderName.optional(),
    baseUrl: translationProviderUrl.optional(),
    apiKey: translationProviderApiKey.optional(),
    enabled: z.boolean().optional(),
    priority: z.number().int().min(0).max(1_000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "At least one provider field is required");

export const translationBody = z
  .object({
    artifactId,
    targetLanguage: subtitleLanguage,
    providerId: translationProviderId,
  })
  .strict();

export const storedSubtitleRequirement = z
  .object({
    language: subtitleLanguage,
    forced: subtitleFlagMode,
    hearingImpaired: subtitleFlagMode,
    minScore: z.number().finite().min(0).max(1000).default(0),
    cutoffScore: z.number().finite().min(0).max(1000).default(70),
  })
  .strict()
  .refine((value) => value.minScore <= value.cutoffScore, "Minimum score exceeds cutoff");

export const subtitleSearchBody = z
  .object({
    mediaFileAssetId: z.string().uuid(),
    language: subtitleLanguage,
    forced: subtitleFlagMode,
    hearingImpaired: subtitleFlagMode,
    minScore: z.number().finite().min(0).max(1000).default(0),
    cutoffScore: z.number().finite().min(0).max(1000).default(70),
    mediaTitle: z.string().trim().min(1).max(512).optional(),
    season: z.number().int().min(0).max(1000).optional(),
    episode: z.number().int().min(0).max(10000).optional(),
    fileHash: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const subtitlePlaceBody = subtitleSearchBody
  .extend({
    candidate: z
      .object({
        provider: z.string().trim().min(1).max(128),
        downloadRef: z.string().trim().min(1).max(512),
      })
      .strict(),
  })
  .strict();

export const postSubtitlesTranscribeBodySchema = z.object({
  mediaFileAssetId: z.string().min(1).max(200),
  language: z.string().regex(/^[a-z]{2,3}$/),
});

export const putSubtitlesTranslationProvidersByIdParamsSchema = z.object({
  id: translationProviderId,
});

export const requestSchema_3e6683a2b3 = z.record(z.string(), z.array(subtitleLanguage));

export const requestSchema_1138180da2 = z.array(subtitleLanguage);
