import { z } from "zod";
import { videoReplacementBindingSchema } from "./video-upgrade-history.js";

export const activityPhaseSchema = z.enum([
  "SEARCHING",
  "DECIDING",
  "QUEUED",
  "DISPATCHING",
  "DOWNLOADING",
  "RECONCILING",
  "DOWNLOADED",
  "VERIFYING",
  "IMPORTING",
  "POST_PROCESSING",
  "PUBLISHING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "BLOCKED",
]);
export type ActivityPhase = z.infer<typeof activityPhaseSchema>;

export const activityBucketSchema = z.enum(["ACTIVE", "HISTORY", "ATTENTION"]);
export type ActivityBucket = z.infer<typeof activityBucketSchema>;

export const activityCancellationSchema = z.enum([
  "CANCEL_SUPPORTED",
  "CANCEL_REQUESTED",
  "NOT_CANCELLABLE",
  "ALREADY_TERMINAL",
]);
export type ActivityCancellation = z.infer<typeof activityCancellationSchema>;

export const activityProgressSchema = z.object({
  percent: z.number().min(0).max(100).nullable(),
  downloadedBytes: z.number().nonnegative().nullable(),
  totalBytes: z.number().nonnegative().nullable(),
  speedBytesPerSecond: z.number().nonnegative().nullable(),
  uploadSpeedBytesPerSecond: z.number().nonnegative().nullable(),
  etaSeconds: z.number().nonnegative().nullable(),
  ratio: z.number().nonnegative().nullable(),
  seeding: z.boolean().nullable(),
  trackerState: z.string().nullable(),
  labels: z.array(z.string()),
  downloadPath: z.string().nullable(),
  infoHash: z.string().nullable(),
});
export type ActivityProgress = z.infer<typeof activityProgressSchema>;

export const activityExplanationSchema = z.object({
  code: z.string(),
  whatHappened: z.string(),
  why: z.string(),
  mediarrAction: z.string(),
  userActionRequired: z.boolean(),
  /** OP106: for a permission failure, who owns the path and a command that fixes it. */
  permission: z
    .object({
      path: z.string(),
      ownerUid: z.number().nullable(),
      ownerGid: z.number().nullable(),
      mode: z.string().nullable(),
      processUid: z.number().nullable(),
      processGid: z.number().nullable(),
      fixCommand: z.string(),
    })
    .optional(),
});

export const activityActionSchema = z.object({
  kind: z.enum([
    "RETRY",
    "RETRY_SEARCH",
    "CANCEL",
    "BLOCK_RELEASE",
    "OPEN_SEARCH",
    "INSPECT_DECISION",
    "OPEN_ENTITY",
    "OPEN_ATTENTION",
  ]),
  label: z.string(),
  enabled: z.boolean(),
  disabledReason: z.string().nullable(),
  href: z.string().nullable(),
  command: z.string().nullable(),
});
export type ActivityAction = z.infer<typeof activityActionSchema>;

export const activityItemSchema = z.object({
  id: z.string(),
  type: z.string(),
  bucket: activityBucketSchema,
  domain: z.string(),
  entityRef: z.string().nullable(),
  entityTitle: z.string(),
  canonicalIdentity: z.string().nullable(),
  representation: z.string().nullable(),
  phase: activityPhaseSchema,
  state: z.string(),
  progress: activityProgressSchema,
  source: z.string().nullable(),
  client: z.object({ id: z.string(), name: z.string(), kind: z.string() }).nullable(),
  jobRef: z.string().nullable(),
  grabRef: z.string().nullable(),
  importRef: z.string().nullable(),
  decisionRef: z.string().nullable(),
  attentionRef: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  error: activityExplanationSchema.nullable(),
  attention: z.boolean(),
  provenance: z.array(z.string()),
  lastEvent: z.object({ type: z.string(), occurredAt: z.string() }).nullable(),
  cancellation: activityCancellationSchema,
  actions: z.array(activityActionSchema),
  /** SN098: who did it. `user` with a null name is a removed account; `system` is automatic. */
  actor: z
    .object({ kind: z.enum(["user", "system"]), name: z.string().nullable() })
    .optional(),
  /**
   * OP017: why this was grabbed, read from the search that found it. `null` = not derivable (the
   * row is not a grab, or its search is no longer recorded); absent = an older server.
   */
  origin: z.enum(["automatic", "upgrade", "manual", "recovery"]).nullable().optional(),
  /** OP065: exact completed journal records only; absent on older servers/non-video rows. */
  replacementHistory: z.object({ status: z.literal("unknown") }).strict().or(z.object({
    status: z.literal("recorded"), entries: z.array(z.object({ historyId: z.string().uuid(), binding: videoReplacementBindingSchema }).strict()).min(1).max(25),
  }).strict().refine(value => value.entries.every(entry => entry.binding.status === "recorded") &&
    new Set(value.entries.map(entry => entry.historyId)).size === value.entries.length)).optional(),
});
export type ActivityItem =z.infer<typeof activityItemSchema>;

export const activityListQuerySchema = z.object({
  domain: z.string().optional(),
  entity: z.string().optional(),
  text: z.string().optional(),
  representation: z.string().optional(),
  state: z.string().optional(),
  phase: activityPhaseSchema.optional(),
  client: z.string().optional(),
  source: z.string().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
  order: z.enum(["asc", "desc"]).default("desc"),
});
export type ActivityListQuery = z.infer<typeof activityListQuerySchema>;

export const activityListResponseSchema = z.object({
  items: z.array(activityItemSchema),
  page: z.object({ cursor: z.string().nullable(), hasMore: z.boolean(), limit: z.number() }),
});
export type ActivityListResponse = z.infer<typeof activityListResponseSchema>;

export const activityTransitionSchema = z.object({
  phase: activityPhaseSchema,
  state: z.string(),
  occurredAt: z.string(),
  explanation: z.string().nullable(),
});

export const activityDetailSchema = z.object({
  item: activityItemSchema,
  selectedRelease: z.string().nullable(),
  score: z.number().nullable(),
  transitions: z.array(activityTransitionSchema),
  subjobs: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      status: z.string(),
      phase: z.string().nullable(),
      attempt: z.number(),
      executionGeneration: z.number(),
      startedAt: z.string().nullable(),
      finishedAt: z.string().nullable(),
    })
  ),
  mediaTruth: z.object({ status: z.string(), explanation: z.string().nullable() }).nullable(),
  journal: z
    .object({
      planId: z.string(),
      status: z.string(),
      operationCount: z.number().nullable(),
      completedOperations: z.number(),
      failedOperations: z.number(),
      result: z.string().nullable(),
    })
    .nullable(),
  recovery: z.object({ state: z.string(), explanation: z.string() }).nullable(),
});
export type ActivityDetail = z.infer<typeof activityDetailSchema>;

export const activityDetailResponseSchema = z.object({ activity: activityDetailSchema });
export type ActivityDetailResponse = z.infer<typeof activityDetailResponseSchema>;

/**
 * The five stations a title passes: wanted, choice, download, import, subtitles. `count` is the
 * number the station's own page lists; null means "not known (yet)" and is never shown as 0.
 */
export const pipelineStationIdSchema = z.enum(["wanted", "choice", "download", "import", "subtitles"]);
export type PipelineStationId = z.infer<typeof pipelineStationIdSchema>;

export const pipelineStationSchema = z.object({
  id: pipelineStationIdSchema,
  count: z.number().int().nonnegative().nullable(),
  /** the walk stopped at its bound: read `count` as "this many or more" */
  capped: z.boolean(),
  /** why `count` is null, so the page says it instead of showing a zero */
  unknown: z.enum(["counting", "failed", "no_profile", "no_sweep"]).nullable(),
  /** entries within `count` that need a person */
  attention: z.number().int().nonnegative(),
  /** work of this station is executing right now */
  running: z.boolean(),
  /** when a stored or walked count was taken; null when it was read for this answer */
  measuredAt: z.string().nullable(),
});
export type PipelineStation = z.infer<typeof pipelineStationSchema>;

export const pipelineStationsResponseSchema = z.object({
  stations: z.array(pipelineStationSchema).length(5),
  /** missing titles per media type, from the same walk as the wanted count */
  wantedByDomain: z.record(z.string(), z.number().int().nonnegative()),
  /** grabs imported during the last seven days */
  importedLastWeek: z.number().int().nonnegative(),
});
export type PipelineStationsResponse = z.infer<typeof pipelineStationsResponseSchema>;
