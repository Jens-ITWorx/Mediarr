import { z } from "zod";

const uuid = z.string().uuid();
const label = z
  .string()
  .min(1)
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/)
  .refine((value) => !!value.trim());
const file = z
  .object({
    id: uuid,
    fileName: z
      .string()
      .min(1)
      .max(1024)
      .regex(/^[^/\\\u0000-\u001f\u007f-\u009f]+$/)
      .nullable(),
    sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .strict();

export const musicRenditionFilesSchema = z
  .object({
    version: z.literal(1),
    albumId: uuid,
    editionId: uuid,
    representationId: uuid,
    rows: z
      .array(
        z
          .object({
            trackId: uuid,
            disc: z.number().int().min(1).max(2_147_483_647),
            number: z.number().int().min(1).max(2_147_483_647),
            title: label.nullable(),
            state: z.enum(["unmapped", "registered", "recorded_missing", "needs_review"]),
            file: file.nullable(),
          })
          .strict()
          .refine((row) =>
            row.state === "unmapped"
              ? row.file === null
              : row.file !== null && (row.state === "needs_review" || row.file.fileName !== null)
          )
      )
      .max(100),
    page: z
      .object({
        offset: z.number().int().min(0).max(10_000),
        limit: z.number().int().min(1).max(100),
        total: z.number().int().min(0).max(10_000),
        hasMore: z.boolean(),
        sort: z.enum(["default", "size-asc", "size-desc"]),
      })
      .strict(),
  })
  .strict()
  .refine(
    (view) =>
      new Set(view.rows.map((row) => row.trackId)).size === view.rows.length &&
      view.rows.length ===
        Math.min(view.page.limit, Math.max(0, view.page.total - view.page.offset)) &&
      view.page.hasMore === view.page.offset + view.rows.length < view.page.total
  );
export type MusicRenditionFiles = z.infer<typeof musicRenditionFilesSchema>;
