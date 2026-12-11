import { z } from "zod";

export const CREATOR_RECENT_PAGE_MAX = 50;
export const CREATOR_RECENT_CURSOR_TTL_MS = 10 * 60_000;
export const creatorRecentQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(CREATOR_RECENT_PAGE_MAX).default(24),
  cursor: z.string().min(1).max(1500).optional(),
});
export const creatorRecentItemSchema = z.strictObject({
  id: z.string().uuid(), title: z.string(),
  creator: z.strictObject({ id: z.string().uuid(), name: z.string() }),
  publishedAt: z.iso.datetime().nullable(),
  durationSeconds: z.number().finite().nonnegative().nullable(),
  contentKind: z.string(),
  status: z.enum(["on-disk", "recorded-missing", "wanted", "live", "upcoming", "discovered", "unknown"]),
  artworkUrl: z.string().regex(/^\/api\/v1\/artwork\/poster\/[a-f0-9-]{36}$/i).nullable(),
});
export const creatorRecentResponseSchema = z.strictObject({
  scope: z.literal("registered-creators"),
  order: z.literal("publication-desc-id-asc-unknown-last"),
  readAt: z.iso.datetime(), windowStartedAt: z.iso.datetime(),
  pageSize: z.number().int().min(1).max(CREATOR_RECENT_PAGE_MAX),
  items: z.array(creatorRecentItemSchema).max(CREATOR_RECENT_PAGE_MAX),
  nextCursor: z.string().min(1).max(1500).nullable(),
});
export type CreatorRecentItem = z.infer<typeof creatorRecentItemSchema>;
export type CreatorRecentResponse = z.infer<typeof creatorRecentResponseSchema>;
