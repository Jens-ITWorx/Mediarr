import { z } from "zod";
import { formatSchema, putBooksWorksByIdFormatsBodySchema } from "./books.js";
export const BOOK_AUTHOR_FORMAT_PAGE_SIZE = 50;
export const BOOK_AUTHOR_FORMAT_TRANSACTION_MS = 20_000;
export const authorFormatSelectionSchema = z.array(formatSchema).max(4).refine(value => new Set(value).size === value.length);
export const authorFormatParamsSchema = z.strictObject({ authorId: z.string().uuid() });
export const authorFormatReviewQuerySchema = z.strictObject({
  formats: z.string().max(32).refine(value => authorFormatSelectionSchema.safeParse(value ? value.split(",") : []).success),
  after: z.string().uuid().optional(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).refine(value => !value.after || !!value.expectedRevision, { message: "A continuation needs the current review revision" });
const intent = putBooksWorksByIdFormatsBodySchema.shape.expectedTargets.element;
export const authorFormatCountsSchema = z.strictObject({ works: z.number().int().nonnegative(), changedWorks: z.number().int().nonnegative(), addedTargets: z.number().int().nonnegative(), updatedTargets: z.number().int().nonnegative(), removedTargets: z.number().int().nonnegative(), unchangedTargets: z.number().int().nonnegative() });
export const authorFormatReviewSchema = z.strictObject({
  scope: z.literal("current-registered-author-works"), author: z.strictObject({ id: z.string().uuid(), name: z.string(), monitored: z.boolean() }),
  formats: authorFormatSelectionSchema, revision: z.string().regex(/^[a-f0-9]{64}$/), readAt: z.iso.datetime(),
  limits: z.strictObject({ previewPageSize: z.literal(50), transactionMs: z.literal(20000) }),
  counts: authorFormatCountsSchema,
  works: z.array(z.strictObject({ id: z.string().uuid(), title: z.string(), monitored: z.boolean(), before: z.array(intent), after: z.array(intent.omit({ id: true }).extend({ id: z.string().nullable() })), changed: z.boolean() })).max(50),
  nextAfter: z.string().uuid().nullable(),
});
export const authorFormatApplySchema = z.strictObject({ formats: authorFormatSelectionSchema, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) });
export const authorFormatAckSchema = z.strictObject({ scope: z.literal("current-registered-author-works"), authorId: z.string().uuid(), reviewedRevision: z.string().regex(/^[a-f0-9]{64}$/), counts: authorFormatCountsSchema });
export type AuthorFormatReview = z.infer<typeof authorFormatReviewSchema>;
export type AuthorFormatCounts = z.infer<typeof authorFormatCountsSchema>;
export type AuthorFormatSelection = z.infer<typeof authorFormatSelectionSchema>;
