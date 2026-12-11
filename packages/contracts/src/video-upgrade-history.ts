import { z } from "zod";
const id = z.string().uuid(), timestamp = z.string().datetime(), digest = z.string().regex(/^[a-f0-9]{64}$/);
const recordedFacts = z.object({
  quality: z.string().min(1).max(80).nullable(), qualitySource: z.enum(["recorded-import", "unknown"]),
  formatScore: z.number().finite().nullable(), formatScoreSource: z.enum(["canonical-admission", "unknown"]),
}).strict().refine(value => (value.quality !== null) === (value.qualitySource === "recorded-import") && (value.formatScore !== null) === (value.formatScoreSource === "canonical-admission"));
const fileName = z.string().min(1).max(255).refine(value => value !== "." && value !== ".." && !/[\\/\u0000-\u001f\u007f-\u009f]/u.test(value));
/** Immutable capture-time names and identities; never hydrated from today's files. */
export const videoReplacementBindingSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown") }).strict(),
  z.object({ status: z.literal("recorded"),
    oldFiles: z.array(z.object({ assetId: id, fileName, quality: z.string().min(1).max(80).nullable(),
      disposition: z.enum(["recycled", "retained", "unknown"]) }).strict()).min(1).max(64),
    newFile: z.object({ assetId: id, fileName, quality: z.string().min(1).max(80).nullable() }).strict(),
  }).strict().refine(value => new Set(value.oldFiles.map(file => file.assetId)).size === value.oldFiles.length &&
    value.oldFiles.every(file => file.assetId !== value.newFile.assetId)),
]);
export type VideoReplacementBinding = z.infer<typeof videoReplacementBindingSchema>;
export const videoUpgradeHistoryEntrySchema = z.object({
  id, kind: z.enum(["movie", "series"]), parentId: id, itemId: id, editionId: id.nullable(), slot: z.string().min(1).max(200),
  episode: z.object({ id, seasonNumber: z.number().int().nonnegative(), episodeNumber: z.number().int().nonnegative(), title: z.string().max(1000).nullable() }).strict().nullable(),
  recordedAt: timestamp, outcome: z.enum(["upgraded", "replacement_unconfirmed", "old_retained"]),
  reason: z.enum(["quality_upgrade", "format_score_upgrade", "revision_upgrade", "admission_unknown", "classification_unknown", "old_retained", "ownership_unknown"]),
  before: recordedFacts, after: recordedFacts, policyDigest: digest.nullable(), verification: z.literal("journal-recorded"),
  replacement: videoReplacementBindingSchema.optional(),
}).strict().refine(value => (value.kind === "movie" ? value.parentId === value.itemId && value.episode === null : value.episode?.id === value.itemId) &&
  (value.outcome === "upgraded") === ["quality_upgrade", "format_score_upgrade", "revision_upgrade"].includes(value.reason) && (value.outcome === "old_retained") === (value.reason === "old_retained") &&
  (value.outcome !== "upgraded" || value.policyDigest !== null && value.before.quality !== null && value.after.quality !== null) &&
  (value.reason !== "quality_upgrade" || value.before.quality !== value.after.quality) &&
  (value.reason !== "format_score_upgrade" || value.before.formatScore !== null && value.after.formatScore !== null && value.after.formatScore > value.before.formatScore));
export const videoUpgradeHistoryParamsSchema = z.object({ kind: z.enum(["movie", "series"]), id }).strict();
export const videoUpgradeHistoryQuerySchema = z.object({ cursor: z.string().min(1).max(4096).optional(), limit: z.coerce.number().int().min(1).max(25).default(25) }).strict();
const page = { cursor: z.string().nullable(), nextCursor: z.string().nullable(), complete: z.boolean(), coverage: z.literal("captured-records-only") };
export const videoUpgradeHistoryPageSchema = z.object({ ...page, kind: z.enum(["movie", "series"]), id, entries: z.array(videoUpgradeHistoryEntrySchema).max(25) }).strict().refine(value => value.complete === (value.nextCursor === null) && value.entries.every(entry => entry.kind === value.kind && entry.parentId === value.id) && new Set(value.entries.map(entry => entry.id)).size === value.entries.length);
export const videoRecentUpgradesQuerySchema = z.object({ kind: z.enum(["movie", "series"]), q: z.string().trim().max(200).default(""), days: z.coerce.number().int().min(1).max(365).default(7), cursor: z.string().min(1).max(4096).optional(), limit: z.coerce.number().int().min(1).max(25).default(25) }).strict();
export const videoRecentUpgradesPageSchema = z.object({
  ...page, kind: z.enum(["movie", "series"]), q: z.string(), window: z.object({ since: timestamp, asOf: timestamp }).strict(),
  items: z.array(z.object({ card: z.object({ id, title: z.string(), year: z.number().int().nullable(), posterUrl: z.string().nullable(), monitored: z.boolean() }).strict(), latestUpgrade: videoUpgradeHistoryEntrySchema }).strict()).max(25),
}).strict().refine(value => value.complete === (value.nextCursor === null) && Date.parse(value.window.since) < Date.parse(value.window.asOf) && value.items.every(item => item.card.id === item.latestUpgrade.parentId && item.latestUpgrade.kind === value.kind && item.latestUpgrade.outcome === "upgraded" && item.latestUpgrade.recordedAt >= value.window.since && item.latestUpgrade.recordedAt <= value.window.asOf) && new Set(value.items.map(item => item.card.id)).size === value.items.length);
export type VideoUpgradeHistoryEntry = z.infer<typeof videoUpgradeHistoryEntrySchema>;
export type VideoUpgradeHistoryPage = z.infer<typeof videoUpgradeHistoryPageSchema>;
export type VideoRecentUpgradesPage = z.infer<typeof videoRecentUpgradesPageSchema>;
