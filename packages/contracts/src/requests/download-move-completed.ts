import { z } from "zod";

export const downloadMoveParamsSchema = z
  .object({ id: z.string().uuid(), externalId: z.string().min(1).max(256) })
  .strict();
export const downloadMoveTargetSchema = z
  .object({
    rootId: z.string().min(1).max(200),
    relativePath: z
      .string()
      .max(2048)
      .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Invalid folder selection"),
  })
  .strict();
export const downloadMoveBrowseSchema = downloadMoveTargetSchema.extend({
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});
export const downloadMoveModeSchema = z.enum(["after-completion", "relocate-now"]);
export const downloadMoveBlockedReasonSchema = z.enum([
  "unsupported",
  "root-unavailable",
  "protected-namespace",
  "mapping-unavailable",
  "mapping-ambiguous",
  "mapping-roundtrip-mismatch",
  "target-changed",
  "client-unavailable",
  "identity-unproven",
  "source-in-use",
  "files-incomplete",
  "destination-occupied",
  "not-completed",
  "already-completed",
  "native-state-unknown",
  "review-expired",
  "configuration-changed",
  "outcome-unknown",
  "target-changes-disabled",
]);
/** Server-only adapter read; a location readback is not proof bytes have finished moving. */
export const downloadMoveNativeStateSchema = z
  .object({
    mode: downloadMoveModeSchema,
    enabled: z.boolean(),
    path: z.string().max(2048).nullable(),
    canDisable: z.boolean(),
    totalSizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .strict();
export type DownloadMoveNativeState = z.infer<typeof downloadMoveNativeStateSchema>;
export const downloadMovePreviewInputSchema = z
  .object({ enabled: z.boolean(), target: downloadMoveTargetSchema.nullable() })
  .strict()
  .superRefine((value, ctx) => {
    if (value.enabled && !value.target)
      ctx.addIssue({ code: "custom", message: "Choose a registered destination folder" });
  });
export const downloadMoveApplySchema = z
  .object({
    reviewToken: z.string().uuid(),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    operationId: z.string().uuid(),
    confirmed: z.literal(true),
  })
  .strict();
export const downloadMovePreviewSchema = z
  .object({
    clientId: z.string().uuid(),
    externalId: z.string().max(256),
    mode: downloadMoveModeSchema.nullable(),
    enabled: z.boolean(),
    target: downloadMoveTargetSchema.nullable(),
    state: z.enum(["ready", "held"]),
    blockedReason: downloadMoveBlockedReasonSchema.nullable(),
    reviewToken: z.string().uuid().nullable(),
    revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    expiresAt: z.string().datetime().nullable(),
    effect: z.enum(["configure-future-completion", "move-completed-data-now"]).nullable(),
    proof: z
      .object({
        namespace: z.literal("configured-client-path-mapping"),
        localFolder: z.literal("existing-directory-at-review"),
        remoteWriteability: z.literal("not-proven"),
        futureFilesystemState: z.literal("not-proven"),
      })
      .strict()
      .nullable(),
    requiresConfirmation: z.literal(true),
  })
  .strict();
export const downloadMoveReceiptSchema = z
  .object({
    operationId: z.string().uuid(),
    clientId: z.string().uuid(),
    externalId: z.string().max(256),
    mode: downloadMoveModeSchema,
    outcome: z.enum(["acknowledged", "outcome-unknown", "rejected"]),
    confirmedNativeState: z.boolean(),
    bytesMoved: z.literal("not-certified"),
    automaticRetry: z.literal(false),
  })
  .strict();
export type DownloadMoveTarget = z.infer<typeof downloadMoveTargetSchema>;
export type DownloadMoveBlockedReason = z.infer<typeof downloadMoveBlockedReasonSchema>;
export type DownloadMovePreview = z.infer<typeof downloadMovePreviewSchema>;
export type DownloadMoveReceipt = z.infer<typeof downloadMoveReceiptSchema>;
