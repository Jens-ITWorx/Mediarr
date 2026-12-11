import { z } from "zod";

const id = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const resourceRef = z
  .string()
  .refine((value) => value.startsWith("album:") && id.safeParse(value.slice(6)).success);
const filePath = z
  .string()
  .max(8192)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
export const musicOrganizationPageQuerySchema = z
  .object({
    resourceRef,
    after: id.optional(),
    expectedRevision: revision.optional(),
  })
  .strict()
  .refine(
    (value) => !value.after || !!value.expectedRevision,
    "A cursor requires its reviewed revision"
  );
export const musicOrganizationPageSchema = z
  .object({
    resourceRef,
    previewOnly: z.literal(true),
    totalFiles: z.number().int().nonnegative().max(10000),
    truncated: z.literal(false),
    executionSupported: z.boolean(),
    page: z
      .object({
        offset: z.number().int().nonnegative().max(10000),
        nextCursor: id.nullable(),
        revision,
      })
      .strict(),
    rows: z
      .array(
        z
          .object({
            fileAssetId: id,
            currentPath: filePath,
            proposedPath: filePath.nullable(),
            status: z.enum(["ready", "unchanged", "needs_review"]),
            representation: z.string().max(1000).nullable(),
            quality: z.string().max(1000).nullable(),
            releaseGroup: z.string().max(1000).nullable(),
            warnings: z.array(z.string().max(8192)).max(32),
            companions: z.array(z.never()).max(0),
            companionsTruncated: z.literal(false),
          })
          .strict()
      )
      .max(250),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.rows.map((row) => row.fileAssetId)).size === value.rows.length &&
      value.page.offset + value.rows.length <= value.totalFiles &&
      (value.page.nextCursor === null
        ? value.page.offset + value.rows.length === value.totalFiles
        : value.rows.length === 250 &&
          value.page.nextCursor === value.rows.at(-1)?.fileAssetId &&
          value.page.offset + value.rows.length < value.totalFiles),
    "Incomplete organization page"
  );
export type MusicOrganizationPage = z.infer<typeof musicOrganizationPageSchema>;
export type MusicOrganizationPageQuery = z.infer<typeof musicOrganizationPageQuerySchema>;
