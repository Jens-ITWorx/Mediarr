import { apiErrorSchema } from "./error.js";
import { z } from "zod";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";
import { musicRenditionAcquisitionTargetSchema } from "./music-rendition-acquisition-review.js";
import {
  MusicRenditionDesiredAssignmentSnapshotSchema,
  MusicRenditionDesiredAssignmentValuesSchema,
} from "./music-rendition-desired-assignment.js";
import { musicRenditionQualityViewSchema } from "./music-representation-readiness.js";

const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const reason = z.string().min(1).max(500).nullable();
const option = z.strictObject({ id: uuid, label: z.string().min(1).max(320) });
const audioTargetQuery = z
  .string()
  .max(256)
  .transform((value, context) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "Invalid Music audio goal." });
      return z.NEVER;
    }
  })
  .pipe(AudioRenditionTargetSchema);

/** Omitted fields keep the current wish; the review never writes. */
export const musicRenditionDesiredSettingsQuerySchema = z.strictObject({
  editionId: uuid,
  profileId: uuid.optional(),
  rootFolderId: uuid.optional(),
  audioTarget: audioTargetQuery.optional(),
});

export const musicRenditionDesiredSettingsReviewSchema = z.strictObject({
  version: z.literal(1),
  actorUserId: uuid,
  target: musicRenditionAcquisitionTargetSchema,
  snapshot: MusicRenditionDesiredAssignmentSnapshotSchema,
  assignment: MusicRenditionDesiredAssignmentValuesSchema,
  profile: option,
  root: option,
  quality: musicRenditionQualityViewSchema,
  profileOptions: z.array(option).max(64),
  profileOptionsTruncated: z.boolean(),
  rootOptions: z.array(option).max(64),
  rootOptionsTruncated: z.boolean(),
  editable: z.boolean(),
  reason,
  reasonMessage: apiErrorSchema.shape.displayMessage,
  candidateRevision: revision,
  reviewToken: revision,
});

export const musicRenditionDesiredSettingsWriteSchema = z.strictObject({
  version: z.literal(1),
  editionId: uuid,
  assignment: MusicRenditionDesiredAssignmentValuesSchema,
  expectedRevision: revision,
  expectedCandidateRevision: revision,
  reviewToken: revision,
});

export const musicRenditionDesiredAcquisitionReviewQuerySchema = z.strictObject({
  editionId: uuid,
  trackId: uuid.optional(),
});

const reviewedTrack = z.strictObject({
  id: uuid,
  discNumber: z.number().int().min(1).max(2147483647),
  trackNumber: z.number().int().min(1).max(2147483647),
  title: z.string().min(1).max(8192),
});

export const musicRenditionDesiredAcquisitionReviewSchema = z
  .strictObject({
    version: z.literal(1),
    actorUserId: uuid,
    target: musicRenditionAcquisitionTargetSchema,
    track: reviewedTrack.nullable(),
    preparedRevision: revision,
    desiredRevision: revision.nullable(),
    root: option,
    audioGoal: AudioRenditionTargetSchema,
    quality: musicRenditionQualityViewSchema,
    tracks: z.strictObject({
      total: z.number().int().min(0).max(10000),
      unmapped: z.number().int().min(0).max(10000),
    }),
    activeJobId: uuid.nullable(),
    access: z.strictObject({ canAcquire: z.boolean(), reason, reasonMessage: apiErrorSchema.shape.displayMessage }),
    reviewToken: revision,
  })
  .refine((review) => review.tracks.unmapped <= review.tracks.total)
  .refine(
    (review) =>
      !review.access.canAcquire ||
      (review.track !== null && review.desiredRevision !== null && review.access.reason === null),
    { message: "An acquirable desired review names one exact track and desired revision" }
  );

export const musicRenditionDesiredAcquisitionConfirmSchema = z.strictObject({
  version: z.literal(1),
  editionId: uuid,
  trackId: uuid,
  expectedPreparedRevision: revision,
  expectedDesiredRevision: revision,
  reviewToken: revision,
});

export const musicRenditionDesiredAcquisitionQueuedSchema = z.strictObject({
  version: z.literal(1),
  target: musicRenditionAcquisitionTargetSchema,
  trackId: uuid,
  jobId: uuid,
  disposition: z.enum(["queued", "already_queued"]),
});

export type MusicRenditionDesiredSettingsQuery = z.infer<
  typeof musicRenditionDesiredSettingsQuerySchema
>;
export type MusicRenditionDesiredSettingsReview = z.infer<
  typeof musicRenditionDesiredSettingsReviewSchema
>;
export type MusicRenditionDesiredSettingsWrite = z.infer<
  typeof musicRenditionDesiredSettingsWriteSchema
>;
export type MusicRenditionDesiredAcquisitionReview = z.infer<
  typeof musicRenditionDesiredAcquisitionReviewSchema
>;
export type MusicRenditionDesiredAcquisitionConfirm = z.infer<
  typeof musicRenditionDesiredAcquisitionConfirmSchema
>;
export type MusicRenditionDesiredAcquisitionQueued = z.infer<
  typeof musicRenditionDesiredAcquisitionQueuedSchema
>;
