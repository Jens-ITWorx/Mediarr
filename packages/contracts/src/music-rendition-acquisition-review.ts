import { z } from "zod";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";
import {
  musicRenditionQualityViewSchema,
  musicRenditionTrackCountsSchema,
} from "./music-representation-readiness.js";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const musicRenditionAcquisitionTargetSchema = z
  .object({
    albumIdentityId: z.string().uuid(),
    editionId: z.string().uuid(),
    representationId: z.string().uuid(),
  })
  .strict();

export const musicRenditionAcquisitionReviewQuerySchema = z
  .object({ editionId: z.string().uuid() })
  .strict();

export const musicRenditionAcquisitionReviewSchema = z
  .object({
    version: z.literal(1),
    actorUserId: z.string().uuid(),
    target: musicRenditionAcquisitionTargetSchema,
    bindingRevision: revision,
    reviewToken: revision,
    slotKey: z.string().min(1).max(32),
    root: z.object({ id: z.string().uuid(), label: z.string().min(1).max(64) }).strict(),
    audioGoal: AudioRenditionTargetSchema,
    quality: musicRenditionQualityViewSchema,
    tracks: musicRenditionTrackCountsSchema,
    access: z
      .object({ canAcquire: z.boolean(), reason: z.string().min(1).max(500).nullable() })
      .strict(),
  })
  .strict();

export const musicRenditionAcquisitionConfirmSchema = z
  .object({
    version: z.literal(1),
    editionId: z.string().uuid(),
    expectedBindingRevision: revision,
    reviewToken: revision,
  })
  .strict();

export const musicRenditionAcquisitionQueuedSchema = z
  .object({
    version: z.literal(1),
    target: musicRenditionAcquisitionTargetSchema,
    jobId: z.string().uuid(),
    disposition: z.enum(["queued", "already_queued"]),
  })
  .strict();

export type MusicRenditionAcquisitionReview = z.infer<typeof musicRenditionAcquisitionReviewSchema>;
export type MusicRenditionAcquisitionConfirm = z.infer<
  typeof musicRenditionAcquisitionConfirmSchema
>;
export type MusicRenditionAcquisitionQueued = z.infer<typeof musicRenditionAcquisitionQueuedSchema>;
