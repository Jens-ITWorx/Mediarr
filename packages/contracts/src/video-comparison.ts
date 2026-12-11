import { z } from "zod";
const id = z.string().uuid(), digest = z.string().regex(/^[a-f0-9]{64}$/), config = z.string().regex(/^[a-f0-9]{16}$/), language = z.string().min(2).max(35), text = z.string().min(1).max(80);
export const videoComparisonReviewSchema = z.object({ snapshotId: id, configFingerprint: config, fingerprint: digest }).strict();
export const videoComparisonQuerySchema = z.object({
  resourceRef: z.string().min(1).max(256).regex(/^(?:(?:movie|episode|series):[a-fA-F0-9-]{36}|(?:season|seasons):[a-fA-F0-9-]{36}(?::[0-9,.-]{1,80})?)$/).refine(value => z.string().uuid().safeParse(value.split(":")[1]).success),
  attemptId: id, snapshotId: id, configFingerprint: config,
  representationTag: z.string().min(1).max(200).optional(), representationSlotKey: z.string().min(1).max(200).optional(),
}).strict();
export const videoComparisonReasonSchema = z.enum(["legacy_binding", "invalid_snapshot", "policy_changed", "selection_changed", "ownership_unknown", "too_many_files", "analysis_unknown", "analysis_stale", "subtitles_incomplete", "custom_format_unknown", "size_unknown", "pack_scope", "candidate_scope_unknown"]);
const state = z.enum(["known", "unknown", "stale"]);
const file = z.object({
  id, quality: text.nullable(),
  video: z.object({ width: z.number().int().nonnegative().nullable(), height: z.number().int().nonnegative().nullable(), codec: text.nullable(), state }).strict(),
  audio: z.object({ languages: z.array(language).max(64), codecs: z.array(text).max(64), state, languageState: state, codecState: state, source: z.enum(["recorded-analysis", "live-operator-correction"]), atmos: z.literal("unknown") }).strict(),
  subtitles: z.object({ embedded: z.array(language).max(64), external: z.array(language).max(128), state, embeddedState: state, externalState: state }).strict(),
  formatScore: z.number().finite().nullable(), formatScoreSource: z.enum(["live-explicit-ids", "unknown"]),
}).strict().refine(value => (value.formatScore !== null) === (value.formatScoreSource === "live-explicit-ids"));
export const videoComparisonSchema = z.object({
  version: z.literal(1), resourceRef: z.string().max(256), attemptId: id, snapshotId: id, configFingerprint: config,
  representationTag: z.string().max(200).nullable(), representationSlotKey: z.string().max(200).nullable(),
  selection: z.object({ kind: z.enum(["movie", "episode"]), parentId: id, itemId: id, editionId: id.nullable(), slotKey: z.string().min(1).max(200), representationId: id.nullable() }).strict().nullable(),
  capturedAt: z.string().datetime(), fingerprint: digest.nullable(), policyDigest: digest.nullable(),
  state: z.enum(["recorded", "missing", "unknown", "stale-search", "not-comparable"]),
  reasons: z.array(videoComparisonReasonSchema).max(13), complete: z.boolean(), ownershipComplete: z.boolean(),
  size: z.object({ bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(), basis: z.literal("recorded-media-bytes"), physicalIdentityComplete: z.boolean(), deduplicatedAliases: z.number().int().nonnegative().max(64) }).strict(),
  files: z.array(file).max(64),
  candidateGroups: z.array(z.object({ groupKey: z.string().min(1).max(512), comparable: z.boolean(), reason: z.enum(["pack", "scope_unknown"]).nullable() }).strict().refine(value => value.comparable === (value.reason === null))).max(2000),
  candidateGroupsComplete: z.boolean(),
}).strict().refine(value =>
  new Set(value.files.map(entry => entry.id)).size === value.files.length && new Set(value.candidateGroups.map(group => group.groupKey)).size === value.candidateGroups.length &&
  (value.fingerprint !== null) === (value.ownershipComplete && ["recorded", "missing"].includes(value.state)) &&
  (value.fingerprint === null || value.selection !== null && value.policyDigest !== null && value.candidateGroupsComplete) &&
  (value.state !== "missing" || value.files.length === 0 && value.size.bytes === 0) &&
  (value.state !== "recorded" || value.files.length > 0) &&
  (value.selection === null || value.selection.kind !== "movie" || value.selection.parentId === value.selection.itemId));
export type VideoComparison = z.infer<typeof videoComparisonSchema>;
export type VideoComparisonReview = z.infer<typeof videoComparisonReviewSchema>;
export type VideoComparisonQuery = z.infer<typeof videoComparisonQuerySchema>;
