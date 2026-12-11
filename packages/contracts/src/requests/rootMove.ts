/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const resourceRef = z.string().regex(/^(?:movie|series):[^:]+$/);

export const rootFolderId = z.string().min(1).max(256);
export const rootOverrideActionSchema = z
  .object({
    slotKey: z.string().min(1).max(256),
    rootFolderId: rootFolderId.nullable(),
    expectedRevision: z.number().int().min(0).max(2_147_483_645),
  })
  .strict();
const queryOverride = z
  .string()
  .max(2048)
  .transform((value, ctx): unknown => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "Root policy action must be valid JSON" });
      return z.NEVER;
    }
  })
  .pipe(rootOverrideActionSchema);
export const rootMovePolicyQuerySchema = z.object({ resourceRef }).strict();

export const requestSchema_b6c5165b02 = z
  .object({
    resourceRef,
    targetRootFolderId: rootFolderId,
    override: rootOverrideActionSchema.optional(),
    files: z
      .array(
        z
          .object({
            fileAssetId: z.string().min(1),
            token: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict()
      )
      .max(250),
  })
  .strict()
  .refine((input) => input.files.length > 0 || input.override !== undefined, {
    path: ["files"],
    message: "An explicit root policy action is required when no files are moved",
  });

export const requestSchema_05cd5a9eb8 = z.string().min(1);

export const requestSchema_6c057f7adb = z
  .object({ resourceRef, targetRootFolderId: rootFolderId, override: queryOverride.optional() })
  .strict();
