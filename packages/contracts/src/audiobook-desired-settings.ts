import { apiErrorSchema } from "./error.js";
import { z } from "zod";
import {
  AudiobookDesiredAssignmentSnapshotSchema,
  AudiobookDesiredAssignmentValuesSchema,
  AudiobookDesiredRootIdSchema,
} from "./audiobook-desired-assignment.js";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";
import { AudiobookQualityPolicySchema } from "./audiobook-quality-policy.js";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const rootPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"));
const targetQuery = z
  .string()
  .max(256)
  .transform((value, context) => {
    if (value === "default") return null;
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({ code: "custom", message: "Invalid Audio technical goal." });
      return z.NEVER;
    }
  })
  .pipe(AudioRenditionTargetSchema.nullable());
const defaultableProfile = z
  .union([z.string().uuid(), z.literal("default")])
  .transform((value) => (value === "default" ? null : value));
const defaultableRoot = z
  .union([AudiobookDesiredRootIdSchema, z.literal("default")])
  .transform((value) => (value === "default" ? null : value));

/** Omitted fields retain the current wish; default explicitly clears an override. */
export const AudiobookDesiredSettingsQuerySchema = z.strictObject({
  qualityProfileId: defaultableProfile.optional(),
  rootFolderId: defaultableRoot.optional(),
  audioTarget: targetQuery.optional(),
});
export const AudiobookDesiredSettingsWriteSchema = z.strictObject({
  assignment: AudiobookDesiredAssignmentValuesSchema,
  expectedRevision: revision,
  expectedPolicyRevision: revision,
  expectedRootRevision: revision,
});
export const AudiobookDesiredSettingsReviewSchema = z.strictObject({
  editionId: z.string().uuid(),
  snapshot: AudiobookDesiredAssignmentSnapshotSchema,
  assignment: AudiobookDesiredAssignmentValuesSchema,
  editable: z.boolean(),
  reason: z.string().max(1024).nullable(),
  reasonMessage: apiErrorSchema.shape.displayMessage,
  resolvedProfileId: z.string().uuid(),
  audioPolicy: AudiobookQualityPolicySchema,
  libraryRoot: rootPath,
  rootOptions: z
    .array(
      z.strictObject({
        id: AudiobookDesiredRootIdSchema,
        label: z.string().min(1).max(64),
        path: rootPath,
      })
    )
    .max(64),
  rootOptionsTruncated: z.boolean(),
  revision,
  policyRevision: revision,
  rootRevision: revision,
});
export type AudiobookDesiredSettingsQuery = z.infer<typeof AudiobookDesiredSettingsQuerySchema>;
export type AudiobookDesiredSettingsWrite = z.infer<typeof AudiobookDesiredSettingsWriteSchema>;
export type AudiobookDesiredSettingsReview = z.infer<typeof AudiobookDesiredSettingsReviewSchema>;
