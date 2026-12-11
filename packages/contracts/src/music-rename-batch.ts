import { z } from "zod";

const id = z.string().uuid();
const token = z.string().regex(/^[a-f0-9]{64}$/);
const resourceRef = z
  .string()
  .refine((value) => value.startsWith("album:") && id.safeParse(value.slice(6)).success);
const filePath = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const distinct = (ids: string[]) => new Set(ids).size === ids.length;
export const musicRenameBatchSelectionSchema = z
  .object({
    resourceRef,
    mode: z.literal("organize").optional(),
    organizationRevision: token.optional(),
    fileAssetIds: z.array(id).min(1).max(25).refine(distinct, "Select each file once"),
  })
  .strict();
export const musicRenameBatchApplySchema = z
  .object({
    resourceRef,
    mode: z.literal("organize").optional(),
    organizationRevision: token.optional(),
    token,
    items: z
      .array(z.object({ fileAssetId: id, token }).strict())
      .min(1)
      .max(25)
      .refine((items) => distinct(items.map((item) => item.fileAssetId)), "Select each file once"),
  })
  .strict();
export const musicRenameBatchReviewSchema = z
  .object({
    resourceRef,
    mode: z.literal("organize").optional(),
    organizationRevision: token.optional(),
    token,
    rows: z
      .array(
        z
          .object({
            fileAssetId: id,
            token,
            currentPath: filePath,
            proposedPath: filePath,
            sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            sha256: token,
          })
          .strict()
      )
      .min(1)
      .max(25)
      .refine((rows) => distinct(rows.map((row) => row.fileAssetId))),
  })
  .strict();
export const musicRenameBatchAckSchema = z
  .object({
    resourceRef,
    mode: z.literal("organize").optional(),
    organizationRevision: token.optional(),
    token,
    status: z.literal("queued"),
    operations: z
      .array(
        z
          .object({
            fileAssetId: id,
            planId: z.string().regex(/^rename-[a-f0-9]{64}$/),
            jobId: id,
          })
          .strict()
      )
      .min(1)
      .max(25)
      .refine((rows) => distinct(rows.map((row) => row.fileAssetId))),
  })
  .strict();
export type MusicRenameBatchReview = z.infer<typeof musicRenameBatchReviewSchema>;
export type MusicRenameBatchApply = z.infer<typeof musicRenameBatchApplySchema>;
export type MusicRenameBatchAck = z.infer<typeof musicRenameBatchAckSchema>;
