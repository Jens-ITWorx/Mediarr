import { z } from "zod";
import { musicTrackFilesSnapshotSchema } from "./music-track-files.js";
import { musicRenditionOrganizationTargetSchema } from "./music-rendition-organization.js";

export const musicRenditionAudioReviewSchema = z
  .object({
    version: z.literal(1),
    actorUserId: z.string().uuid(),
    target: musicRenditionOrganizationTargetSchema,
    root: z.object({ id: z.string().uuid(), label: z.string().min(1).max(64) }).strict(),
    catalog: musicTrackFilesSnapshotSchema.shape.catalog,
    file: musicTrackFilesSnapshotSchema.shape.files.element,
    artistCredits: musicTrackFilesSnapshotSchema.shape.artistCredits,
  })
  .strict();
export const musicRenditionAudioAnalyzeSchema = z
  .object({
    version: z.literal(1),
    editionId: z.string().uuid(),
    fileAssetId: z.string().uuid(),
    expectedActorUserId: z.string().uuid(),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export const musicRenditionAudioAnalyzeAckSchema = z
  .object({
    version: z.literal(1),
    target: musicRenditionOrganizationTargetSchema,
    jobId: z.string().uuid(),
    disposition: z.enum(["queued", "reused"]),
  })
  .strict();
