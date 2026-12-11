import { z } from "zod";

const renditionText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value));

export const renditionTransferCandidateSchema = z
  .object({
    id: renditionText(256),
    username: renditionText(256),
    online: z.boolean(),
    hasFreeUploadSlot: z.boolean(),
    uploadSpeed: z.number().nonnegative().nullable(),
    queueLength: z.number().int().nonnegative().nullable(),
    folder: renditionText(4096),
    files: z
      .array(
        z
          .object({
            filename: renditionText(4096),
            sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            extension: z.string().min(1).max(16).nullable(),
            bitRate: z.number().nonnegative().nullable().optional(),
            lengthSeconds: z.number().nonnegative().nullable().optional(),
          })
          .strict()
      )
      .min(1)
      .max(5000),
    totalSizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    audioFileCount: z.number().int().min(1).max(5000),
    observedAt: z.iso.datetime(),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.files.map((file) => file.filename.replace(/\\/g, "/"))).size ===
      value.files.length
  );
