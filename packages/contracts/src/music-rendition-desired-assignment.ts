import { z } from "zod";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";
import { musicRenditionAcquisitionTargetSchema } from "./music-rendition-acquisition-review.js";

export const MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE = 2_147_483_647;
export const MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES = 256;

/** Explicit future wishes, never a rewrite of the prepared material configuration. */
export const MusicRenditionDesiredAssignmentValuesSchema = z.strictObject({
  profileId: z.string().uuid(),
  rootFolderId: z.string().uuid(),
  audioTarget: AudioRenditionTargetSchema,
});
export type MusicRenditionDesiredAssignmentValues = z.infer<
  typeof MusicRenditionDesiredAssignmentValuesSchema
>;

export const MusicRenditionDesiredAssignmentWriteSchema = z.strictObject({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  assignment: MusicRenditionDesiredAssignmentValuesSchema,
});
export type MusicRenditionDesiredAssignmentWrite = z.infer<
  typeof MusicRenditionDesiredAssignmentWriteSchema
>;

const timestamp = z.iso
  .datetime()
  .length(24)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const common = {
  version: z.literal(1),
  target: musicRenditionAcquisitionTargetSchema,
  assignment: MusicRenditionDesiredAssignmentValuesSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
};
export const MusicRenditionDesiredAssignmentSnapshotSchema = z
  .discriminatedUnion("source", [
    z.strictObject({
      ...common,
      source: z.literal("legacy"),
      sequence: z.literal(0),
      createdAt: z.null(),
      updatedAt: z.null(),
    }),
    z.strictObject({
      ...common,
      source: z.literal("desired"),
      sequence: z.number().int().min(1).max(MUSIC_RENDITION_DESIRED_ASSIGNMENT_MAX_SEQUENCE),
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  ])
  .refine((value) => value.source === "legacy" || value.updatedAt >= value.createdAt);
export type MusicRenditionDesiredAssignmentSnapshot = z.infer<
  typeof MusicRenditionDesiredAssignmentSnapshotSchema
>;
