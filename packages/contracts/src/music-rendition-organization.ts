import { z } from "zod";

const uuid = z.string().uuid();
const token = z.string().regex(/^[a-f0-9]{64}$/);
const planId = z.string().regex(/^rename-[a-f0-9]{64}$/);
const relativePath = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\\\u0000-\u001f\u007f-\u009f]+$/)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !/^[A-Za-z]:/.test(value) &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );

export const musicRenditionOrganizationTargetSchema = z
  .object({
    albumIdentityId: uuid,
    editionId: uuid,
    representationId: uuid,
    trackId: uuid,
    fileAssetId: uuid,
  })
  .strict();
export type MusicRenditionOrganizationTarget = z.infer<
  typeof musicRenditionOrganizationTargetSchema
>;
export const musicRenditionOrganizationReviewQuerySchema = z
  .object({ editionId: uuid, fileAssetId: uuid })
  .strict();
export const musicRenditionOrganizationReviewSchema = z
  .object({
    version: z.literal(1),
    actorUserId: uuid,
    target: musicRenditionOrganizationTargetSchema,
    slotKey: z.string().min(1).max(32),
    root: z.object({ id: uuid, label: z.string().min(1).max(64) }).strict(),
    status: z.enum(["ready", "unchanged", "needs_review"]),
    currentRelativePath: relativePath,
    proposedRelativePath: relativePath.nullable(),
    reviewToken: token.nullable(),
    access: z
      .object({ canOrganize: z.boolean(), reason: z.string().min(1).max(500).nullable() })
      .strict(),
  })
  .strict()
  .superRefine((view, ctx) => {
    if (view.status === "ready" && (!view.proposedRelativePath || !view.reviewToken))
      ctx.addIssue({
        code: "custom",
        message: "Ready organization requires an exact target and review",
      });
    if (view.access.canOrganize && view.status !== "ready")
      ctx.addIssue({ code: "custom", message: "Only a ready review can organize a file" });
    if (view.status !== "ready" && view.reviewToken !== null)
      ctx.addIssue({
        code: "custom",
        message: "Non-ready organization cannot carry a confirmation token",
      });
  });
export type MusicRenditionOrganizationReview = z.infer<
  typeof musicRenditionOrganizationReviewSchema
>;
export const musicRenditionOrganizationConfirmSchema = z
  .object({
    version: z.literal(1),
    editionId: uuid,
    fileAssetId: uuid,
    reviewToken: token,
  })
  .strict();
export const musicRenditionOrganizationAckSchema = z
  .object({
    version: z.literal(1),
    target: musicRenditionOrganizationTargetSchema,
    planId,
    jobId: uuid,
  })
  .strict();
export const musicRenditionOrganizationOperationSchema = z
  .object({
    version: z.literal(1),
    editionId: uuid,
    fileAssetId: uuid,
    planId,
  })
  .strict();
export const musicRenditionOrganizationCancelAckSchema = z
  .object({
    version: z.literal(1),
    target: musicRenditionOrganizationTargetSchema,
    planId,
    status: z.literal("cancelled"),
  })
  .strict();
export const musicRenditionOrganizationCancelSchema =
  musicRenditionOrganizationOperationSchema.extend({ expectedActorUserId: uuid });
export const musicRenditionOrganizationHistorySchema = z
  .object({
    version: z.literal(1),
    target: musicRenditionOrganizationTargetSchema,
    operations: z
      .array(
        z
          .object({
            planId,
            status: z.enum([
              "planned",
              "executing",
              "metadata_pending",
              "needs_review",
              "completed",
              "cancelled",
            ]),
            currentRelativePath: relativePath,
            proposedRelativePath: relativePath,
            canRecover: z.boolean(),
            canCancel: z.boolean().default(false),
            error: z.string().min(1).max(500).nullable(),
            createdAt: z
              .string()
              .max(40)
              .refine((value) => Number.isFinite(Date.parse(value))),
            updatedAt: z
              .string()
              .max(40)
              .refine((value) => Number.isFinite(Date.parse(value))),
          })
          .strict()
      )
      .max(100),
  })
  .strict();
