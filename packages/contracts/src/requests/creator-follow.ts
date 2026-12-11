import { z } from "zod";

const providerId = z.string().regex(/^[1-9][0-9]{0,15}$/);
export function creatorFollowDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value &&
    parsed.getUTCFullYear() > 0
    ? value
    : null;
}
export const creatorFollowIdentitySchema = z.discriminatedUnion("provider", [
  z
    .object({
      provider: z.literal("tmdb"),
      personId: providerId,
      role: z.enum(["actor", "director"]),
      domain: z.enum(["movie", "series"]),
    })
    .strict(),
  z
    .object({
      provider: z.literal("openlibrary"),
      personId: z.string().regex(/^OL[1-9][0-9]*A$/),
      role: z.literal("author"),
      domain: z.literal("book"),
      authorIdentityId: z.string().uuid(),
    })
    .strict(),
]);
export type CreatorFollowIdentity = z.infer<typeof creatorFollowIdentitySchema>;
export const creatorFollowSelectionSchema = z
  .object({
    identity: creatorFollowIdentitySchema,
    representationProfileId: z.string().uuid().nullable().default(null),
    formats: z
      .array(
        z
          .object({
            format: z.enum(["epub", "pdf", "azw3", "mobi"]),
            qualityProfileId: z.string().uuid(),
          })
          .strict()
      )
      .min(1)
      .max(4)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.identity.domain === "book"
        ? !value.formats || value.representationProfileId !== null
        : value.formats !== undefined
    )
      ctx.addIssue({ code: "custom", message: "Review native defaults for this media type" });
    if (
      value.formats &&
      new Set(value.formats.map((item) => item.format)).size !== value.formats.length
    )
      ctx.addIssue({ code: "custom", message: "Duplicate desired book format" });
  });
export type CreatorFollowSelection = z.infer<typeof creatorFollowSelectionSchema>;
export const creatorFollowCommitSchema = z
  .object({
    selection: creatorFollowSelectionSchema,
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
    expiresAt: z.string().datetime(),
    enabled: z.boolean(),
  })
  .strict();
export const creatorFollowPolicySchema = z
  .object({
    version: z.literal(1),
    selection: creatorFollowSelectionSchema,
    actorUserId: z.string().uuid(),
    name: z.string().min(1).max(200),
    configurationDigest: z.string().regex(/^[a-f0-9]{64}$/),
    followedAt: z.string().datetime(),
  })
  .strict();
export type CreatorFollowPolicy = z.infer<typeof creatorFollowPolicySchema>;
export const creatorFollowEntrySchema = z
  .object({
    providerId: z.string().min(1).max(64),
    domain: z.enum(["movie", "series", "book"]),
    title: z.string().min(1).max(300),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    year: z.number().int().min(1).max(9999).nullable(),
    announcement: z.enum(["planned", "future-date", "future-year", "unknown", "historical"]),
    adult: z.boolean().nullable(),
  })
  .strict();
export type CreatorFollowEntry = z.infer<typeof creatorFollowEntrySchema>;
export const creatorFollowItemSchema = z
  .object({
    identity: creatorFollowIdentitySchema,
    entry: creatorFollowEntrySchema,
    observedAt: z.string().datetime(),
  })
  .strict();
export const CREATOR_FOLLOW_PROVIDER = "creator-follow";
export const creatorFollowKind = (domain: "movie" | "series" | "book") =>
  `creator-follow-${domain}`;
const choice = z
  .object({ id: z.string().min(1).max(200), name: z.string().min(1).max(200) })
  .strict();
const rootChoice = z
  .object({ id: z.string().min(1).max(200), label: z.string().max(200) })
  .strict();
export const creatorFollowSearchInputSchema = z
  .object({ provider: z.enum(["tmdb", "openlibrary"]), q: z.string().trim().min(2).max(100) })
  .strict();
export const creatorFollowSearchViewSchema = z
  .object({
    provider: z.enum(["tmdb", "openlibrary"]),
    q: z.string().max(100),
    results: z
      .array(
        z
          .object({
            personId: z.string().min(1).max(64),
            name: z.string().min(1).max(200),
            knownFor: z.string().max(100).nullable(),
          })
          .strict()
      )
      .max(5),
    moreResults: z.enum(["yes", "no", "unknown"]),
  })
  .strict();
export const creatorFollowOptionsQuerySchema = z
  .object({ domain: z.enum(["movie", "series", "book"]), after: z.string().uuid().optional() })
  .strict();
export const creatorFollowOptionsViewSchema = z
  .object({
    domain: z.enum(["movie", "series", "book"]),
    profileKind: z.enum(["representation", "quality"]),
    profiles: z.array(choice).max(25),
    defaultProfileId: z.string().uuid().nullable(),
    nextCursor: z.string().uuid().nullable(),
    complete: z.boolean(),
    formats: z.array(z.enum(["epub", "pdf", "azw3", "mobi"])).max(4),
    defaultFormats: z.array(z.enum(["epub", "pdf", "azw3", "mobi"])).max(4),
    roots: z.array(rootChoice).max(32),
    source: z.literal("native-configuration"),
  })
  .strict();
export const creatorFollowPreviewSchema = z
  .object({
    selection: creatorFollowSelectionSchema,
    name: z.string().min(1).max(200),
    profiles: z.array(choice).max(4),
    roots: z.array(rootChoice).max(32),
    author: z
      .object({ id: z.string().uuid(), name: z.string().max(200), monitored: z.boolean() })
      .strict()
      .nullable(),
    heldReason: z.enum(["author-monitoring-off"]).nullable(),
    sourceId: z.string().uuid().nullable(),
    enabled: z.boolean(),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    expiresAt: z.string().datetime(),
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
    limitations: z
      .array(
        z.enum([
          "new-announcements-only",
          "existing-monitoring-preserved",
          "unknown-announcements-held",
          "no-private-domain-activation",
          "native-availability-and-acquisition-gates",
        ])
      )
      .max(5),
  })
  .strict();
export const creatorFollowAckSchema = z
  .object({
    sourceId: z.string().uuid(),
    enabled: z.boolean(),
    monitoringScope: z.literal("future-announcements"),
    existingTitlesChanged: z.literal(false),
  })
  .strict();
export const creatorFollowListQuerySchema = z
  .object({
    after: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export const creatorFollowListViewSchema = z
  .object({
    follows: z
      .array(
        z
          .object({
            sourceId: z.string().uuid(),
            identity: creatorFollowIdentitySchema,
            name: z.string().max(200),
            enabled: z.boolean(),
            lastCheckAt: z.string().datetime().nullable(),
            lastSuccessAt: z.string().datetime().nullable(),
            health: z.enum(["never-checked", "ok", "needs-review"]),
          })
          .strict()
      )
      .max(25),
    nextCursor: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    complete: z.boolean(),
    unavailable: z.number().int().nonnegative().max(25),
  })
  .strict();
export type CreatorFollowPreview = z.infer<typeof creatorFollowPreviewSchema>;
export type CreatorFollowOptionsView = z.infer<typeof creatorFollowOptionsViewSchema>;
export type CreatorFollowSearchView = z.infer<typeof creatorFollowSearchViewSchema>;
export type CreatorFollowListView = z.infer<typeof creatorFollowListViewSchema>;
export type CreatorFollowAck = z.infer<typeof creatorFollowAckSchema>;
