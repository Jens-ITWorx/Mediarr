/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const MBID = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "MusicBrainz id expected"
  )
  .transform((value) => value.toLowerCase());

export const getMusicAlbumsByAlbumIdReleasesParamsSchema = z.object({ albumId: z.string() });

export const getMusicTracksByTrackIdLyricsParamsSchema = z.object({
  trackId: z.string().min(1).max(200),
});

export const patchMusicAlbumsByAlbumIdBodySchema = z
  .object({
    expectedMonitored: z.boolean(),
    expectedArtistId: z.string().min(1).max(128),
    expectedArtistMonitored: z.boolean(),
    monitored: z.boolean(),
  })
  .strict();

export const postMusicAlbumsByAlbumIdReleaseBodySchema = z.object({ releaseMbid: MBID });

export const getMusicArtistsByIdParamsSchema = z.object({ id: z.string() });

export const patchMusicArtistsByIdBodySchema = z
  .object({ expectedMonitored: z.boolean(), monitored: z.boolean() })
  .strict();

export const postMusicArtistsFromMusicbrainzBodySchema = z.boolean().default(true);

export const postMusicArtistsFromMusicbrainzBodySchema_62d5 = z
  .array(z.string().max(120))
  .max(32)
  .optional();

export const postMusicArtistsFromMusicbrainzBodySchema_f8ee = z
  .string()
  .max(120)
  .nullable()
  .optional();

export const postMusicArtistsFromMusicbrainzBodySchema_7cea = z
  .enum(["album", "ep", "single", "compilation", "live"])
  .default("album");

export const postMusicArtistsBodySchema = z.object({
  name: z.string().min(1),
  monitored: z.boolean().optional(),
});

export const getMusicSearchArtistsByMbidReleaseGroupsQuerySchema = z.object({
  offset: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
});

export const getMusicSearchArtistsByMbidReleaseGroupsParamsSchema = z.object({ mbid: MBID });

export const getMusicSearchArtistsQuerySchema = z.object({
  q: z.string().trim().min(2).max(120),
  limit: z.coerce.number().int().min(1).max(25).default(10),
});

export const getMusicAlbumsQuerySchema = z
  .object({
    limit: z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(100))
      .optional(),
    offset: z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number)
      .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER))
      .optional(),
    q: z.string().max(500).optional(),
    monitored: z.enum(["all", "true", "false"]).optional(),
    sort: z.enum(["size", "added"]).optional(),
    order: z.enum(["asc", "desc"]).optional(),
    complete: z.literal("incomplete").optional(),
    compilations: z.literal("only").optional(),
    quality: z.literal("mixed").optional(),
    /** OM022: a decade start year such as "1990"; albums released in that decade. */
    decade: z
      .string()
      .regex(/^(19|20)[0-9]0$/)
      .transform(Number)
      .optional(),
  })
  .refine(
    (query) =>
      query.limit !== undefined ||
      (query.offset === undefined &&
        query.q === undefined &&
        query.monitored === undefined &&
        query.complete === undefined &&
        query.compilations === undefined &&
        query.quality === undefined &&
        query.decade === undefined &&
        query.sort === undefined &&
        query.order === undefined),
    "Album filters require limit"
  );

export const getMusicAlbumsByAlbumIdRepresentationsByRepresentationIdTracksQuerySchema = z
  .object({
    offset: z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number)
      .pipe(z.number().int().min(0).max(10_000))
      .default(0),
    limit: z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(100))
      .default(25),
    sort: z.enum(["default", "size-asc", "size-desc"]).default("default"),
  })
  .strict();

export const getMusicAlbumsByAlbumIdRepresentationsByRepresentationIdTracksParamsSchema = z
  .object({ albumId: z.string().uuid(), representationId: z.string().uuid() })
  .strict();

export const getMusicAlbumsByAlbumIdRepresentationsReadinessQuerySchema = z.object({}).strict();

export const getMusicAlbumsByAlbumIdRepresentationsReadinessParamsSchema = z
  .object({ albumId: z.string().uuid() })
  .strict();
