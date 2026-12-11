import { z } from "zod";
export const comicCreatorRoleSchema = z.enum(["writer", "penciller"]);
export const comicCreatorSourceSchema = z.enum(["comicinfo", "comicvine"]);
export const comicCreatorParamsSchema = z.object({ id: z.uuid() }).strict();
export const comicCreatorFilterSchema = z
  .object({
    labelKey: z.string().regex(/^[a-f0-9]{64}$/),
    role: comicCreatorRoleSchema.optional(),
    cursor: z.string().max(256).optional(),
  })
  .strict();
export const comicCreatorIndexSchema = z.object({ confirmed: z.literal(true) }).strict();
export const comicCreatorProvenanceSchema = z
  .object({
    kind: comicCreatorSourceSchema,
    reference: z.string().min(1).max(64),
    sourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
    observedAt: z.string().datetime(),
    fileAssetId: z.uuid().nullable(),
  })
  .strict();
export const comicCreatorCreditSchema = z
  .object({
    labelKey: z.string().regex(/^[a-f0-9]{64}$/),
    label: z.string().min(1).max(256),
    role: comicCreatorRoleSchema,
    sources: z.array(comicCreatorProvenanceSchema).min(1).max(2),
  })
  .strict();
export const COMIC_CREATOR_LIMITATIONS = [
  "literal-label-match-no-person-identity",
  "recorded-source-not-live-filesystem",
  "observed-issues-only",
] as const;
export const comicIssueCreatorsSchema = z
  .object({
    issueId: z.uuid(),
    fileAssetId: z.uuid().nullable(),
    state: z.enum(["known", "unknown"]),
    credits: z.array(comicCreatorCreditSchema).max(256),
    sources: z
      .array(
        z
          .object({
            kind: comicCreatorSourceSchema,
            state: z.enum(["known", "empty", "unreadable", "unsupported", "not-observed", "stale"]),
          })
          .strict()
      )
      .length(2),
    limitations: z.array(z.enum(COMIC_CREATOR_LIMITATIONS)).length(3),
  })
  .strict();
export const comicCreatorLibrarySchema = z
  .object({
    labelKey: z.string().regex(/^[a-f0-9]{64}$/),
    role: comicCreatorRoleSchema.nullable(),
    label: z.string().min(1).max(256).nullable(),
    items: z
      .array(
        z
          .object({
            issueId: z.uuid(),
            seriesId: z.uuid(),
            seriesTitle: z.string(),
            issueIdentifier: z.string(),
            title: z.string().nullable(),
            credits: z.array(comicCreatorCreditSchema).max(4),
          })
          .strict()
      )
      .max(25),
    nextCursor: z.string().max(256).nullable(),
    scanned: z.number().int().min(0).max(500),
    coverage: z.literal("recorded-observations-only"),
    limitations: z.array(z.enum(COMIC_CREATOR_LIMITATIONS)).length(3),
  })
  .strict();
export type ComicCreatorRole = z.infer<typeof comicCreatorRoleSchema>;
export type ComicCreatorSource = z.infer<typeof comicCreatorSourceSchema>;
export type ComicCreatorCredit = z.infer<typeof comicCreatorCreditSchema>;
export type ComicIssueCreators = z.infer<typeof comicIssueCreatorsSchema>;
