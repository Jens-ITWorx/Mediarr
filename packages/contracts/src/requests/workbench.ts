/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const mappingSchema = z.object({
  filePath: z.string(),
  domain: z.string(),
  targetPath: z.string(),
  strategy: z.enum(["hardlink", "copy", "move", "register"]),
  sizeBytes: z.number(),
  preserveSource: z.boolean(),
});

export const planItemSchema = mappingSchema.extend({
  ownershipExpectation: z.string().default("unknown:0"),
  identityRevision: z.string().nullable().optional(),
  representationTarget: z.string().nullable().optional(),
  episodeTargets: z.array(z.string()).optional(),
});

export const postWorkbenchReconciliationByIdRejectBodySchema = z.object({
  reason: z.string().min(1).max(500),
});

export const getWorkbenchPlansByIdParamsSchema = z.object({ id: z.string() });

export const postWorkbenchStrikesByFingerprintForgiveParamsSchema = z.object({
  fingerprint: z.string(),
});

export const postWorkbenchQuarantineByIdResolveBodySchema = z.object({
  decision: z.enum(["released", "discarded"]),
  reason: z.string().min(1).max(500),
});

export const getWorkbenchRepairsQuerySchema = z.object({
  mode: z.enum(["all", "restore", "rebuild"]).default("all"),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

export const getWorkbenchMovieSlotTargetQuerySchema = z.object({
  movieId: z.string().min(1).max(200),
  slot: z.string().regex(/^[\w.-]{1,64}$/),
  sourcePath: z.string().min(1).max(4096),
});
export const getWorkbenchMovieSlotReviewQuerySchema = getWorkbenchMovieSlotTargetQuerySchema.extend({inPlace:z.literal("1").optional()});
export const getWorkbenchEpisodeSlotTargetQuerySchema = getWorkbenchMovieSlotReviewQuerySchema.omit({movieId:true}).extend({episodeId:z.string().min(1).max(200)});
export const getWorkbenchSeriesEpisodesQuerySchema = z.object({seriesId:z.string().min(1).max(200),season:z.coerce.number().int().min(0).max(999).optional(),offset:z.coerce.number().int().min(0).max(100000).default(0)});

export const requestSchema_3819946c5d = z.object({
  candidateIds: z.array(z.string()).min(1).max(2000),
  dryRun: z.boolean().default(true),
});

export const postWorkbenchPlansBodySchema = z.object({
  items: z.array(planItemSchema).min(1).max(2000),
  origin: z.string().default("manual"),
  originRef: z.string().nullable().optional(),
});

export const postWorkbenchPlanBodySchema = z.object({ mappings: z.array(mappingSchema) });

export const postWorkbenchScanBodySchema = z.object({
  files: z.array(z.string()).min(1).max(5000),
  repairReason: z.string().optional(),
  domain: z
    .enum(["movie", "episode", "music", "book", "audiobook", "comic", "podcast", "creator", "rom"])
    .optional(),
});

export const getWorkbenchDiscoverQuerySchema = z.object({
  path: z.string(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

export const postWorkbenchUnregisteredMediaAnalyzeBodySchema = z
  .object({ candidateIds: z.array(z.string().min(1).max(128)).min(1).max(100) })
  .strict();

export const postWorkbenchUnregisteredMediaByCandidateIdBindBodySchema = z
  .object({ targetId: z.string().uuid() })
  .strict();

export const getWorkbenchUnregisteredMediaByCandidateIdTargetsParamsSchema = z
  .object({ candidateId: z.string().min(1).max(128) })
  .strict();

export const getWorkbenchUnregisteredMediaByCandidateIdTargetsQuerySchema = z
  .object({ query: z.string().trim().max(160).optional() })
  .strict();

export const postWorkbenchOrphansApplyBodySchema = z
  .object({
    candidateId: z.string().min(32).max(128),
    evidenceToken: z.string().min(43).max(128),
    reviewed: z.literal(true),
  })
  .strict();

export const postWorkbenchOrphansPreviewBodySchema = z
  .object({ candidateId: z.string().min(32).max(128) })
  .strict();

export const getWorkbenchOrphansQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(200).default(100) })
  .strict();

export const postWorkbenchRepresentationGapsApplyBodySchema_9006 = z.literal(true);

export const postWorkbenchRepresentationGapsApplyBodySchema = z.string().min(43).max(128);

export const requestSchema_ad69493013 = z
  .string()
  .min(1)
  .max(256)
  .regex(
    /^(?:(?:movie|episode)-representation|podcast-episode|book-format-target|audiobook-part|comic-issue):[^\s:]{1,200}$/
  );

export const getWorkbenchRepresentationGapsQuerySchema = z
  .object({ limit: z.coerce.number().int().min(1).max(500).default(200) })
  .strict();

export const postWorkbenchExistingLibrariesJobsByIdCancelParamsSchema = z
  .object({ id: z.string().uuid() })
  .strict();

export const postWorkbenchExistingLibrariesScanBodySchema = z
  .object({
    rootId: z.string().max(100),
    mode: z.enum(["preview", "apply"]),
    continueJobId: z.string().uuid().optional(),
  })
  .strict();

export const getWorkbenchBrowseQuerySchema = z
  .object({
    rootId: z.string().max(100),
    relative: z.string().max(4096).default(""),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .strict();
