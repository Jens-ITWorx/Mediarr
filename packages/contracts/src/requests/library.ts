/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const requestSchema_ef32df5004 = z.object({
  start: z.string(),
  end: z.string(),
  domains: z.string().optional(),
  status: z.string().optional(),
  monitored: z.enum(["all", "monitored", "unmonitored"]).optional(),
});

export const requestSchema_e5e352c442 = z.literal("set-minimum-availability");

export const requestSchema_7fc1021668 = z.array(z.string().min(1)).min(1).max(500);

export const requestSchema_f727b5bc95 = z.object({
  ids: z.array(z.string().min(1)).min(1).max(500),
  action: z.enum(["monitor", "unmonitor"]),
});

export const requestSchema_522cdbcd94 = z.boolean().optional();

export const requestSchema_c04fa05173 = z.object({
  ids: z
    .array(z.string().min(1))
    .min(1)
    .max(500)
    .superRefine((ids, context) => {
      if (new Set(ids).size !== ids.length)
        context.addIssue({ code: "custom", message: "episode ids must be unique" });
    }),
  action: z.enum(["monitor", "unmonitor"]),
});

export const patchSeriesByIdEpisodesByEpisodeIdParamsSchema = z.object({
  id: z.string(),
  episodeId: z.string(),
});

export const patchSeriesByIdSeasonsBySeasonParamsSchema = z.object({
  id: z.string(),
  season: z.coerce.number().int().min(0),
});

export const requestSchema_98d9c4f2cd = z.object({ monitored: z.boolean() });

export const getSeriesByIdParamsSchema = z.object({ id: z.string() });

export const getExplainQuerySchema = z.object({ resourceRef: z.string().min(1).max(64) }).strict();

export const deleteRelationsByIdParamsSchema = z.object({ id: z.string().uuid() }).strict();

export const getRelationsCandidatesQuerySchema = z.object({ q: z.string().max(100) }).strict();

export const getRelationsQuerySchema = z.object({ ref: z.string().min(1).max(80) }).strict();

export const postSeriesByIdMonitoringApplyQuerySchema = z.object({}).strict();

export const requestSchema_9e6f9e229d = z.object({ assetId: z.string().uuid() }).strict();

export const requestSchema_2a3c27514a = z.object({ fileAssetId: z.string().uuid() }).strict();

export const postSeriesBodySchema_d6ed = z
  .array(
    z.object({
      season: z.number().int(),
      episode: z.number().int(),
      title: z.string().optional(),
      airDate: z.string().optional(),
      absoluteNumber: z.number().int().optional(),
    })
  )
  .default([]);

export const postSeriesBodySchema_e7c0 = z.string().uuid().optional();

export const postSeriesBodySchema_cd70 = z.enum(["standard", "daily", "anime"]).default("standard");

export const postSeriesBodySchema = z.boolean().default(false);

export const postMoviesBodySchema_3760 = z.string().regex(/^\d+$/).optional();

export const postMoviesBodySchema_e4a2 = z.boolean().default(true);

export const postMoviesBodySchema_31d4 = z.number().int().optional();

export const postMoviesBodySchema = z.string().min(1);

export const videoLibraryFacetFamilySchema = z.enum(["genre", "decade", "root", "profile"]);
export const videoLibraryFacetPageSchema = z.object({
  family: videoLibraryFacetFamilySchema,
  items: z.array(z.object({ value: z.string().min(1).max(200), label: z.string().min(1).max(8192), count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          }).strict()).max(100),
  total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), limit: z.number().int().min(1).max(100), nextOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
}).strict().superRefine((page,ctx)=>{
  if(new Set(page.items.map((item) =>item.value)).size!==page.items.length||page.items.length>page.limit||
      (page.offset+page.items.length>page.total&&page.items.length>0) ||page.nextOffset!==(page.offset+page.items.length<page.total?page.offset+page.items.length:null)||
      (page.nextOffset!==null&&page.items.length===0)
    )
      ctx.addIssue({code:"custom",message:"Incoherent facet page"});
});
export type VideoLibraryFacetPage = z.infer<typeof videoLibraryFacetPageSchema>;

const jumpBucketSchema = z.object({ token: z.string().min(1).max(32), count: z.number().int().safe().positive(), firstOffset: z.number().int().safe().nonnegative(), targetId: z.string().min(1).max(200),
  }).strict();
export const videoLibraryJumpIndexSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), kind: z.enum(["letter", "decade"]), sort: z.enum(["title", "year"]), order: z.enum(["asc", "desc"]), total: z.number().int().safe().nonnegative(), buckets: z.array(jumpBucketSchema).max(64), complete: z.literal(true),
    }).strict().superRefine((index, ctx) => {
    const sum = index.buckets.reduce((n,b) => n+b.count,0);
    const validToken = (token: string) => index.kind === "letter"
      ? /^(?:[A-Z]|0-9|other|unknown)$/.test(token)
      : /^(?:(?:18|19|20|21)\d0|other|unknown)$/.test(token);
    if ((index.kind === "letter") !== (index.sort === "title") || new Set(index.buckets.map((b) => b.token)).size !== index.buckets.length || index.buckets.some(
          (b) => !validToken(b.token) || b.firstOffset >= index.total || b.count > index.total) || !Number.isSafeInteger(sum) || sum !== index.total) ctx.addIssue({ code: "custom", message: "Incoherent jump index" });
  }),
  z.object({ state: z.literal("unsupported"), sort: z.enum(["title", "year", "added", "size", "quality", "imported"]), order: z.enum(["asc", "desc"]),
    }).strict(),
]);
export type VideoLibraryJumpIndex = z.infer<typeof videoLibraryJumpIndexSchema>;
export const videoLibraryJumpResultSchema = z.object({ state: z.enum(["positioned", "unavailable", "unsupported"]), kind: z.enum(["letter", "decade"]), token: z.string().min(1).max(32), offset: z.number().int().safe().nonnegative(), firstOffset: z.number().int().safe().nonnegative().nullable(), targetId: z.string().min(1).max(200).nullable(), count: z.number().int().safe().nonnegative().nullable(),
  }).strict();
export type VideoLibraryJumpResult = z.infer<typeof videoLibraryJumpResultSchema>;

export const requestSchema_2add62fb0b = z.object({
  genre: z.string().trim().min(1).max(120).optional(),
  decade: z.coerce.number().int().min(1900).max(2090).multipleOf(10).optional(),
  // FE115: an exact release year, and titles with (nl) / without (-nl) subtitles of a language
  // according to Mediarr's subtitle inventory.
  year: z.coerce.number().int().min(1870).max(2200).optional(),
  subtitle: z.string().regex(/^-?(nl|en|fr|de|es|it)$/).optional(),
  rootFolderId: z.string().min(1).max(200).optional(),
  representationProfileId: z.string().min(1).max(200).optional(),
  includeFacets: z.union([z.literal("0"),z.literal("1"),z.boolean()]).default(false).transform((value) =>value===true||value==="1"),
  includeJumpIndex: z.union([z.literal("0"),z.literal("1"),z.boolean()]).default(false).transform((value) =>value===true||value==="1"),
  // AU perf (P3): summary=0 leaves out the first page's whole-library aggregates (filter counts,
  // filtered size, quality spread) for small widgets that show only the cards.
  summary: z.union([z.literal("0"),z.literal("1"),z.boolean()]).default(true).transform((value) =>value===true||value==="1"),
  jumpLetter: z.enum(["A","B","C","D","E","F","G","H","I","J","K","L","M","N","O","P","Q","R","S","T","U","V","W","X","Y","Z","0-9","other","unknown",
      ]).optional(),
  jumpDecade: z.union([
    z.enum(["other", "unknown"]),
    z.string().regex(/^(18|19|20|21)\d0$/).transform(Number),
  ]).optional(),
  publicOnly: z.union([z.literal("0"),z.literal("1"),z.boolean()]).default(false).transform((value) =>value===true||value==="1"),
  facetFamily: videoLibraryFacetFamilySchema.optional(),
  facetOffset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  facetLimit: z.coerce.number().int().min(1).max(100).default(100),
  facetSearch: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  /** MA052: the id of the last card the browser already shows; the next page continues after it */
  afterId: z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/).optional(),
  q: z.string().trim().max(200).optional(),
  filter: z
    .enum([
      "all",
      "monitored",
      "unmonitored",
      "missing",
      // FS001: monitored movies without a file that have not reached their minimum availability
      "notyet",
      "available",
      "unwatched",
      "partial",
      "watched",
      // VI042: movies with a present file at this resolution tier (the bar above the grid)
      "quality-2160p",
      "quality-1080p",
      "quality-720p",
      "quality-sd",
      // SN009: titles without poster artwork
      "noartwork",
    ])
    .default("all"),
  // FS003/FS004: current quality (resolution, then source) and the newest imported file
  sort: z.enum(["title", "year", "added", "size", "quality", "imported"]).default("title"),
  order: z.enum(["asc", "desc"]).default("asc"),
}).superRefine((request,ctx)=>{
  if(request.jumpLetter!==undefined&&request.jumpDecade!==undefined)ctx.addIssue({code:"custom",message:"Jump hints are mutually exclusive"});
  if(typeof request.jumpDecade === "number" && (request.jumpDecade < 1800 || request.jumpDecade > 2190 || request.jumpDecade % 10 !== 0))ctx.addIssue({code:"custom",message:"Invalid decade jump token"});
});

export const getLibrarySearchQuerySchema = z.object({
  domain: z.enum(["movie", "series"]),
  q: z.string().trim().min(2).max(200),
  year: z.coerce.number().int().optional(),
});

export const getSeriesSeasonPreviewParamsSchema = z
  .object({ tmdbId: z.string().regex(/^\d+$/) })
  .strict();

/** FS052: exact add candidate and already-registered destination; never accepts a host path. */
export const getAddFolderEvidenceQuerySchema = z
  .object({
    domain: z.enum(["movie", "series"]),
    tmdbId: z.string().regex(/^\d+$/).optional(),
    title: z.string().trim().min(1).max(300),
    year: z.coerce.number().int().min(1800).max(2200).nullable().optional(),
    rootFolderId: z.string().uuid(),
    representationProfileId: z.string().uuid().nullable().optional(),
  })
  .strict();
export const addFolderEvidenceSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("known"),
      domain: z.enum(["movie", "series"]),
      tmdbId: z.string().nullable(),
      title: z.string(),
      year: z.number().int().nullable(),
      rootFolderId: z.string().uuid(),
      relativeFolder: z.string().min(1),
      intentFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      fileEvidence: z
        .object({
          state: z.enum(["empty", "contains_video"]),
          totalObserved: z.number().int().nonnegative(),
          truncated: z.literal(false),
        })
        .strict(),
      workbenchHandoff: z
        .object({
          eligible: z.boolean(),
          reason: z.enum(["registered_library_root", "read_only_root", "unregistered_root"]),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      state: z.enum(["unknown", "missing"]),
      reason: z.enum([
        "unreadable",
        "unsafe_root",
        "incomplete",
        "stale_selection",
        "missing_folder",
        "unknown_template",
      ]),
    })
    .strict(),
]);
export type AddFolderEvidence = z.infer<typeof addFolderEvidenceSchema>;
