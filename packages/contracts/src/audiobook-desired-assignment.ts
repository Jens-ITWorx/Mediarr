import { z } from "zod";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";

export const AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE = 2_147_483_647;
export const AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_TARGET_BYTES = 256;
export const AudiobookDesiredRootIdSchema = z
  .string()
  .uuid()
  .regex(/^[a-f0-9-]{36}$/);

/** A stored null explicitly selects the default; absence of a row retains legacy inheritance. */
export const AudiobookDesiredAssignmentValuesSchema = z.strictObject({
  qualityProfileId: z.string().uuid().nullable(),
  rootFolderId: AudiobookDesiredRootIdSchema.nullable(),
  audioTarget: AudioRenditionTargetSchema.nullable(),
});
export type AudiobookDesiredAssignmentValues = z.infer<
  typeof AudiobookDesiredAssignmentValuesSchema
>;

export const AudiobookDesiredAssignmentWriteSchema = z.strictObject({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  assignment: AudiobookDesiredAssignmentValuesSchema,
});
export type AudiobookDesiredAssignmentWrite = z.infer<typeof AudiobookDesiredAssignmentWriteSchema>;

const common = {
  editionId: z.string().uuid(),
  assignment: AudiobookDesiredAssignmentValuesSchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
};
export const AudiobookDesiredAssignmentSnapshotSchema = z.discriminatedUnion("source", [
  z.strictObject({
    ...common,
    source: z.literal("legacy"),
    assignment: z.strictObject({
      qualityProfileId: z.string().uuid().nullable(),
      rootFolderId: z.null(),
      audioTarget: z.null(),
    }),
    sequence: z.literal(0),
    createdAt: z.null(),
    updatedAt: z.null(),
  }),
  z.strictObject({
    ...common,
    source: z.literal("desired"),
    sequence: z.number().int().min(1).max(AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE),
    createdAt: z.iso.datetime().length(24),
    updatedAt: z.iso.datetime().length(24),
  }),
]);
export type AudiobookDesiredAssignmentSnapshot = z.infer<
  typeof AudiobookDesiredAssignmentSnapshotSchema
>;
