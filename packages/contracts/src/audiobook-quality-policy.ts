import { z } from "zod";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";

export const AudiobookQualityPolicySchema = z
  .strictObject({
    version: z.literal(1),
    target: AudioRenditionTargetSchema,
    /** Explicit single-file MPEG-4 audio plus the .m4b book convention; never a codec claim. */
    container: z.literal("m4b").optional(),
    sizeBytes: z
      .strictObject({
        min: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        max: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      })
      .refine((bounds) => bounds.min !== undefined || bounds.max !== undefined, {
        message: "Audio size bounds must not be empty",
      })
      .refine(
        (bounds) =>
          bounds.min === undefined || bounds.max === undefined || bounds.min <= bounds.max,
        {
          message: "Audio minimum size must not exceed maximum size",
        }
      )
      .optional(),
    /**
     * OM050: accept only releases that are not claimed to be abridged. Title claims are evidence,
     * never proof: a release explicitly named "abridged" is rejected; an unmarked title is kept.
     */
    unabridgedOnly: z.boolean().optional(),
  })
  .refine(
    (policy) =>
      policy.container !== "m4b" ||
      !policy.target.codec ||
      ["aac", "alac"].includes(policy.target.codec),
    { message: "M4B requires a MPEG-4 audio codec goal; container and codec remain separate" }
  );

export type AudiobookQualityPolicy = z.infer<typeof AudiobookQualityPolicySchema>;
