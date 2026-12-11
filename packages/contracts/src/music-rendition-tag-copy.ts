import { z } from "zod";
import {
  musicTitleCopyPreviewSchema,
  musicTitleCopyRetirementPreviewSchema,
} from "./music-title-copy.js";
import { musicRenditionOrganizationTargetSchema } from "./music-rendition-organization.js";

const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const musicRenditionTagCopyModeSchema = z.enum(["tags", "mp3-tags"]);
export const musicRenditionTagCopyReviewQuerySchema = z
  .object({
    editionId: uuid,
    fileAssetId: uuid,
    expectedRevision: revision,
    mode: musicRenditionTagCopyModeSchema,
  })
  .strict();
export const musicRenditionTagCopyReviewSchema = z
  .object({
    version: z.literal(1),
    actorUserId: uuid,
    target: musicRenditionOrganizationTargetSchema,
    preview: musicTitleCopyPreviewSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.preview.albumId !== value.target.albumIdentityId ||
      value.preview.editionId !== value.target.editionId ||
      value.preview.trackId !== value.target.trackId ||
      value.preview.fileId !== value.target.fileAssetId ||
      value.preview.mode === undefined
    )
      ctx.addIssue({ code: "custom", message: "Tag-copy review scope changed" });
  });
export const musicRenditionTagCopyApplySchema = z
  .object({
    version: z.literal(1),
    editionId: uuid,
    fileAssetId: uuid,
    expectedActorUserId: uuid,
    expectedRevision: revision,
    token: revision,
    mode: musicRenditionTagCopyModeSchema,
  })
  .strict();
export const musicRenditionTagCopyAckSchema = z
  .object({
    version: z.literal(1),
    target: musicRenditionOrganizationTargetSchema,
    derivationId: z.string().regex(/^flac-title-[a-f0-9]{64}$/),
    mode: musicRenditionTagCopyModeSchema,
    jobId: uuid,
    disposition: z.enum(["queued", "reused"]),
  })
  .strict();
export const musicRenditionTagCopyOperationQuerySchema = z
  .object({
    editionId: uuid,
    fileAssetId: uuid,
    derivationId: z.string().regex(/^flac-title-[a-f0-9]{64}$/),
  })
  .strict();
export const musicRenditionTagCopyRecoverySchema = musicRenditionTagCopyOperationQuerySchema
  .extend({
    version: z.literal(1),
    expectedActorUserId: uuid,
  })
  .strict();
export const musicRenditionTagCopyRetirementApplySchema = musicRenditionTagCopyRecoverySchema
  .extend({
    expectedRevision: revision,
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    token: revision,
  })
  .strict();
export const musicRenditionTagCopyRetirementReviewSchema = z
  .object({
    version: z.literal(1),
    actorUserId: uuid,
    target: musicRenditionOrganizationTargetSchema,
    mode: musicRenditionTagCopyModeSchema,
    preview: musicTitleCopyRetirementPreviewSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.preview.albumId !== value.target.albumIdentityId ||
      value.preview.editionId !== value.target.editionId ||
      value.preview.trackId !== value.target.trackId ||
      value.preview.fileId !== value.target.fileAssetId
    )
      ctx.addIssue({ code: "custom", message: "Retirement review scope changed" });
  });
export const musicRenditionTagCopyHistorySchema = z
  .object({
    version: z.literal(1),
    actorUserId: uuid,
    target: musicRenditionOrganizationTargetSchema,
    operations: z
      .array(
        z
          .object({
            derivationId: z.string().regex(/^flac-title-[a-f0-9]{64}$/),
            mode: musicRenditionTagCopyModeSchema,
            status: z.enum([
              "planned",
              "copying",
              "copied",
              "mutating",
              "sealed",
              "placing",
              "metadata_pending",
              "completed",
              "needs_review",
              "cancelled",
            ]),
            revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            originalRetained: z.literal(true),
            derivedFileId: uuid.nullable(),
            derivedFileName: z
              .string()
              .min(1)
              .max(255)
              .regex(/^[^/\\\u0000-\u001f\u007f-\u009f]+$/)
              .nullable(),
            canRecover: z.boolean(),
            canRetire: z.boolean(),
          })
          .strict()
      )
      .max(20),
  })
  .strict();
