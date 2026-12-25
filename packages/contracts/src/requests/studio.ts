/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const putSubtitlesProvidersByKeyParamsSchema = z.object({ key: z.string().min(1).max(64) });

export const putSubtitlesProvidersByKeyBodySchema = z
  .object({
    enabled: z.boolean(),
    priority: z.number().int().min(0).max(100),
    // undefined keeps the stored key, "" clears it
    apiKey: z.string().max(512).optional(),
    // undefined keeps the stored proxy, null clears it
    proxy: z
      .object({
        url: z.string().min(1).max(512),
        // undefined keeps stored credentials when the proxy URL is unchanged, "" clears
        username: z.string().max(256).optional(),
        password: z.string().max(512).optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // provider account (OpenSubtitles login): undefined keeps it, null clears it. A stored
    // password is kept when only the username is resent with an empty password.
    account: z
      .object({
        username: z.string().trim().min(1).max(256),
        password: z.string().max(512).optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // undefined keeps the stored cookie, "" clears it
    cookie: z.string().max(8192).optional(),
    // ST075: when the pasted cookie stops working (ISO date/time); null clears it, undefined keeps it
    cookieExpiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();

export const postLibraryConflictsByIdResolveBodySchema = z.object({
  resolution: z.string().min(1).max(500),
});

export const putPolicyProfilesByIdParamsSchema = z.object({ id: z.string() });

export const postHuntCampaignsByIdStateBodySchema = z.object({
  state: z.enum(["active", "paused", "cancelled"]),
});

export const postHuntCampaignsBodySchema = z.object({
  name: z.string().min(1).max(80),
  type: z.enum(["missing", "cutoff", "upgrade"]),
  domain: z.enum(["movie", "series", "comics", "book", "audiobook"]).nullable().optional(),
  batchSize: z.number().int().min(1).max(50).default(5),
  cooldownHours: z.number().int().min(1).max(720).default(24),
});

export const getHuntCampaignsByIdPreviewQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const postPolicyReleaseLabBodySchema_6330 = z
  .array(
    z.object({
      title: z.string().min(1).max(1000),
      sizeBytes: z.number().int().nonnegative().optional(),
      seeders: z.number().int().nonnegative().optional(),
      protocol: z.enum(["torrent", "usenet"]).default("torrent"),
    })
  )
  .min(1)
  .max(8);

export const putPolicyProfilesByIdBodySchema_31d4 = z.number().int().optional();

export const postPolicyReleaseLabBodySchema_1b04 = z.number().positive().max(100000).optional();

export const postPolicyReleaseLabBodySchema_0b66 = z.number().int().min(1800).max(2200).optional();

export const postPolicyReleaseLabBodySchema_7588 = z.string().min(1).max(500).optional();

export const postPolicyReleaseLabBodySchema_6928 = z.string().min(1).max(100).optional();

export const postPolicyReleaseLabBodySchema_0fe7 = z.string().min(1).max(200).optional();

export const postPolicyReleaseLabBodySchema = z.string().min(1).optional();

export const postPolicyFormatsTestBodySchema_308d = z.number().optional();

export const postNamingPreviewBodySchema_9eb8 = z.string().min(1);

export const postPolicyFormatsTestBodySchema = z
  .number()
  .int()
  .min(-1000000)
  .max(1000000)
  .optional();

export const postPolicyFormatsApplyBodySchema_275a = z.string().optional();

export const postPolicyFormatsApplyBodySchema = z.number().int().nonnegative();

export const postPolicyFormatsPlanBodySchema_476e = z.string().max(200).nullable().optional();

export const postPolicyFormatsPlanBodySchema_4a5e = z
  .array(z.string().min(1).max(40))
  .nullable()
  .optional();

export const postPolicyFormatsPlanBodySchema = z.string().min(1).max(120);

export const postPolicyFormatsRollbackBodySchema = z.object({
  version: z.number().int().positive(),
  expectedVersion: z.number().int().nonnegative(),
});

export const postPolicyFormatsRollbackPlanBodySchema = z.object({
  version: z.number().int().positive(),
});

export const putPolicyProfilesByIdBodySchema_4af0 = z.string();

export const putPolicyProfilesByIdBodySchema_3576 = z.record(z.string(), z.number()).optional();

export const putPolicyProfilesByIdBodySchema_2298 = z.number().int().nullable().optional();

export const postNamingPreviewBodySchema_cd94 = z.boolean().optional();

export const putPolicyProfilesByIdBodySchema_b29b = z
  .array(z.array(z.string()))
  .nullable()
  .optional();

export const putPolicyProfilesByIdBodySchema = z.string().trim().min(1).max(120).optional();

export const postPolicyProfilesBodySchema_e4e5 = z.string().datetime().optional();

export const getPolicyProfilesByIdReferencesParamsSchema = z.object({ id: z.string().uuid() });

export const postPolicyProfilesBodySchema_e7c0 = z.string().uuid().optional();

export const postPolicyProfilesBodySchema = z.string().trim().min(1).max(120);

export const putNamingTemplatesByKeyBodySchema = z.object({ template: z.string().min(1) });

/** Colon replacement per library (Radarr and Sonarr "Colon Replacement"). */
export const namingColonPolicySchema = z.enum(["delete", "dash", "space", "smart"]);
export const namingMultiEpisodeStyleSchema = z.enum(["extend", "repeat", "scene", "range", "prefixedRange"]);
/** multiEpisodeStyle null = Mediarr's own (prefixed range, or repeat with gaps). */
export const putNamingColonBodySchema = z
  .object({
    movie: namingColonPolicySchema,
    episode: namingColonPolicySchema,
    multiEpisodeStyle: namingMultiEpisodeStyleSchema.nullable().optional(),
  })
  .strict();

export const putNamingTemplatesByKeyParamsSchema = z.object({
  key: z.enum([
    "movieFile",
    "movieFolder",
    "episodeFile",
    "dailyEpisodeFile",
    "animeEpisodeFile",
    "seriesFolder",
    "seasonFolder",
    "specialsFolder",
    "artistFolder",
    "albumFolder",
    "trackFile",
    "multiDiscTrackFile",
    "authorFolder",
    "bookFile",
  ]),
});

export const putRepresentationPlacementBodySchema = z.object({
  placement: z.enum(["split", "merged"]),
});

export const postNamingPreviewBodySchema_b9c9 = z.string().nullable().optional();

export const postNamingPreviewBodySchema = z.enum(["movie", "episode", "music", "book"]);

/** SN071: an optional real movie for the movie preview (onboarding test drive); in-memory only. */
export const postNamingPreviewMovieSampleSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    year: z.number().int().min(1800).max(3000).nullable().optional(),
    quality: z.string().trim().min(1).max(64).optional(),
    releaseGroup: z.string().trim().min(1).max(64).nullable().optional(),
    edition: z.string().trim().min(1).max(64).nullable().optional(),
    imdbId: z.string().trim().min(1).max(32).nullable().optional(),
    tmdbId: z.string().trim().min(1).max(32).nullable().optional(),
  })
  .strict()
  .optional();
