import { apiErrorSchema } from "./error.js";
import { z } from "zod";
import { AudiobookDesiredAssignmentValuesSchema } from "./audiobook-desired-assignment.js";
import { AudiobookDesiredSettingsReviewSchema } from "./audiobook-desired-settings.js";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
/** Separate from the pristine editor and from authority to move, regenerate or remove media. */
export const AudiobookDesiredReconfigurationReviewSchema = z.strictObject({
  version: z.literal(1),
  purpose: z.literal("populated-desired-settings"),
  settings: AudiobookDesiredSettingsReviewSchema,
  readiness: z.strictObject({
    populated: z.boolean(),
    editable: z.boolean(),
    blockers: z.array(z.string().min(1).max(128)).max(32),
    revision,
    materialRevision: revision,
  }),
  jobHistoryRevision: revision,
  canSave: z.boolean(),
  reason: z.string().max(1024).nullable(),
  reasonMessage: apiErrorSchema.shape.displayMessage,
  revision,
});
export const AudiobookDesiredReconfigurationWriteSchema = z.strictObject({
  assignment: AudiobookDesiredAssignmentValuesSchema,
  expectedRevision: revision,
});
export type AudiobookDesiredReconfigurationReview = z.infer<
  typeof AudiobookDesiredReconfigurationReviewSchema
>;
export type AudiobookDesiredReconfigurationWrite = z.infer<
  typeof AudiobookDesiredReconfigurationWriteSchema
>;
