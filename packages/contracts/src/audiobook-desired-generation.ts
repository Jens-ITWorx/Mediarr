import { apiErrorSchema } from "./error.js";
import { z } from "zod";
import { AudiobookQualityPolicySchema } from "./audiobook-quality-policy.js";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const AudiobookM4bBitrateSchema = z.enum(["64k", "96k", "128k", "192k"]);
export const AudiobookDesiredGenerationQuerySchema = z.strictObject({
  bitrate: AudiobookM4bBitrateSchema.default("128k"),
});
const target = {
  version: z.literal(1),
  editionId: z.string().uuid(),
  representationId: z.string().uuid(),
};
export const AudiobookDesiredGenerationReviewSchema = z.discriminatedUnion("mode", [
  z.strictObject({ ...target, mode: z.literal("legacy") }),
  z.strictObject({
    ...target,
    mode: z.literal("desired"),
    bitrate: AudiobookM4bBitrateSchema,
    desiredRevision: revision,
    sourceRevision: revision,
    generationRevision: revision,
    policyRevision: revision,
    readinessRevision: revision,
    reviewRevision: revision,
    reviewToken: revision,
    expiresAt: z.iso.datetime().length(24),
    libraryRoot: z
      .string()
      .min(1)
      .max(4096)
      .refine(
        (value) => !value.includes("\0") && new TextEncoder().encode(value).byteLength <= 4096
      ),
    audioPolicy: AudiobookQualityPolicySchema,
    canGenerate: z.boolean(),
    reason: z.string().max(1024).nullable(),
  reasonMessage: apiErrorSchema.shape.displayMessage,
  }),
]);
export const AudiobookDesiredGenerationConfirmSchema = z.strictObject({
  bitrate: AudiobookM4bBitrateSchema,
  expectedReviewRevision: revision,
  reviewToken: revision,
  expiresAt: z.iso.datetime().length(24),
});
export const AudiobookDesiredGenerationQueuedSchema = z.strictObject({
  ...target,
  jobId: z.string().uuid(),
  desiredRevision: revision,
  reviewRevision: revision,
  disposition: z.enum(["queued", "already_queued"]),
});
export type AudiobookDesiredGenerationReview = z.infer<
  typeof AudiobookDesiredGenerationReviewSchema
>;
