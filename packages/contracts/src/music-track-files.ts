import { z } from "zod";
import { isPartialCalendarDate } from "./partial-calendar-date.js";
import { musicTrackArtistCreditsSchema } from "./music-artist-credits.js";

const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
  .string()
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const musicBrainzTagComparisonSchema = z.object({
  status: z.enum(["recorded", "unknown", "stale", "invalid"]),
  reason: z.enum(["musicbrainz-evidence-missing", "musicbrainz-evidence-invalid", "recording-identity-missing", "ownership-unverified", "inspection-unavailable", "inspection-stale", "inspection-invalid"]).nullable(),
  releaseMbid: uuid.nullable(),
  recordingMbid: uuid.nullable(),
  fields: z.array(z.object({
    field: z.enum(["title", "trackNumber", "albumArtist"]),
    current: label.nullable(), expected: label.nullable(),
    status: z.enum(["match", "different", "unknown"]),
    managed: z.boolean(), writable: z.boolean(),
  }).strict()).max(3),
}).strict();
export const musicAudioInspectionSchema = z
  .object({
    version: z.literal(1),
    observedAt: z.string().datetime(),
    technical: z
      .object({
        container: z.string().min(1).max(128).nullable(),
        codec: z.string().min(1).max(128),
        durationSeconds: z.number().min(0).max(31_536_000).nullable(),
        bitrate: z.number().int().min(1).max(10_000_000_000).nullable(),
        channels: z.number().int().min(1).max(64).nullable(),
        sampleRate: z.number().int().min(1).max(1_536_000).nullable(),
        bitsPerSample: z.number().int().min(1).max(64).nullable(),
      })
      .strict(),
    tags: z
      .object({
        title: label.nullable(),
        artist: label.nullable(),
        albumArtist: label.nullable(),
        album: label.nullable(),
        date: label.nullable(),
        discNumber: z.number().int().min(1).max(1000).nullable(),
        trackNumber: z.number().int().min(1).max(10000).nullable(),
        trackTotal: z.number().int().min(1).max(10000).nullable(),
      })
      .strict(),
  })
  .strict();

export const musicTrackFilesSnapshotSchema = z
  .object({
    albumId: uuid,
    editionId: uuid,
    trackId: uuid,
    albumFirstReleaseDate: z.string().max(10).refine(isPartialCalendarDate).nullable().optional(),
    artistCredits: musicTrackArtistCreditsSchema.optional(),
    catalog: z
      .object({
        artist: label.nullable(),
        album: label.nullable(),
        title: label.nullable(),
        date: label.nullable(),
        discNumber: z.number().int().min(1).max(1000).nullable(),
        trackNumber: z.number().int().min(1).max(10000).nullable(),
      })
      .strict(),
    files: z
      .array(
        z
          .object({
            id: uuid,
            fileName: z
              .string()
              .min(1)
              .max(1024)
              .regex(/^[^/\\\u0000-\u001f\u007f-\u009f]+$/),
            sizeBytes: integer.nullable(),
            missing: z.boolean(),
            revision: revision.nullable(),
            inspection: musicAudioInspectionSchema.nullable(),
            evidenceStatus: z.enum(["unavailable", "recorded", "stale", "invalid"]),
            musicBrainzTags: musicBrainzTagComparisonSchema.optional(),
            access: z.object({ canAnalyze: z.boolean(), reason: label.nullable() }).strict(),
            titleCopy: z
              .object({
                role: z.enum(["original", "copy"]),
                mode: z.enum(["tags", "mp3-tags"]).optional(),
                derivationId: z.string().regex(/^flac-title-[a-f0-9]{64}$/),
                originalFileId: uuid,
                status: z.enum([
                  "planned",
                  "copying",
                  "copied",
                  "mutating",
                  "sealed",
                  "placing",
                  "metadata_pending",
                  "completed",
                  "needs_review",
                  "cancelled",
                ]),
                canRecover: z.boolean(),
                canRetire: z.boolean().optional(),
                revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
                retired: z.boolean().optional(),
                retainedBytes: integer.nullable().optional(),
              })
              .strict()
              .nullable()
              .optional(),
          })
          .strict()
      )
      .max(100),
    page: z
      .object({
        sort: z.enum(["default", "size-asc", "size-desc"]),
        offset: integer,
        limit: z.number().int().min(1).max(100),
        total: integer,
        hasMore: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .refine(
    (view) =>
      view.albumFirstReleaseDate == null ||
      view.catalog.date === view.albumFirstReleaseDate.slice(0, 4)
  );

export const musicTrackFileAnalyzeSchema = z.object({ expectedRevision: revision }).strict();
export const musicTrackFileAnalyzeAckSchema = z
  .object({
    albumId: uuid,
    editionId: uuid,
    trackId: uuid,
    fileId: uuid,
    jobId: uuid,
    status: z.literal("queued"),
    disposition: z.enum(["queued", "reused"]),
  })
  .strict();
export type MusicTrackFilesSnapshot = z.infer<typeof musicTrackFilesSnapshotSchema>;
export type MusicAudioInspection = z.infer<typeof musicAudioInspectionSchema>;
