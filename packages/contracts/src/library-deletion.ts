import { z } from "zod";

const revision = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * Explicit deletion intents. Files always go through the journal to the recoverable recycle bin;
 * removing the entry is the irreversible part (it also records a re-acquisition tombstone).
 */
export const libraryDeletionModeSchema = z.enum([
  "files_keep_monitoring",
  "files_unmonitor",
  "remove_keep_files",
  "remove_delete_files",
]);
export type LibraryDeletionMode = z.infer<typeof libraryDeletionModeSchema>;
export const libraryDeletionKindSchema = z.enum([
  "movie",
  "series",
  "creator-media",
  "comic-issue",
  "album",
  "book",
  "audiobook-edition",
  "game",
]);

export const libraryDeletionReviewSchema = z.strictObject({
  version: z.literal(1),
  kind: libraryDeletionKindSchema,
  identityId: z.string().uuid(),
  title: z.string().min(1).max(1024),
  year: z.number().int().nullable(),
  monitored: z.boolean(),
  files: z.strictObject({
    count: z.number().int().min(0),
    totalBytes: z.number().int().min(0),
  }),
  modes: z
    .array(
      z.strictObject({
        mode: libraryDeletionModeSchema,
        available: z.boolean(),
        removesEntry: z.boolean(),
        recyclesFiles: z.boolean(),
        requiresTypedTitle: z.boolean(),
        reason: z.string().min(1).max(300).nullable(),
      })
    )
    .length(4),
  runtime: z.strictObject({
    canMutate: z.boolean(),
    filesPlanOnly: z.boolean(),
    reason: z.string().min(1).max(300).nullable(),
  }),
  recycleRetentionDays: z.number().int().min(1),
  revision,
  reviewToken: revision,
});
export type LibraryDeletionReview = z.infer<typeof libraryDeletionReviewSchema>;

export const libraryDeletionRequestSchema = z.strictObject({
  version: z.literal(1),
  mode: libraryDeletionModeSchema,
  expectedRevision: revision,
  reviewToken: revision,
  confirmationTitle: z.string().max(1024).optional(),
});
export type LibraryDeletionRequest = z.infer<typeof libraryDeletionRequestSchema>;

export const libraryDeletionResultSchema = z.strictObject({
  version: z.literal(1),
  mode: libraryDeletionModeSchema,
  status: z.enum(["removed", "plan_only", "reconciliation_required"]),
  filesRecycled: z.number().int().min(0),
  filesStillOnDisk: z.number().int().min(0),
  /** Files kept because another owner (for example a seeding torrent) shares their bytes. */
  filesPreservedShared: z.number().int().min(0),
  entryRemoved: z.boolean(),
  monitored: z.boolean().nullable(),
  tombstoneRecorded: z.boolean(),
});
export type LibraryDeletionResult = z.infer<typeof libraryDeletionResultSchema>;
