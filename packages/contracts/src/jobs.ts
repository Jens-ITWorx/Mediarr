import { z } from "zod";

export const jobStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
export type JobStatusDto = z.infer<typeof jobStatusSchema>;

export const jobSchema = z.object({
  id: z.string(),
  type: z.string(),
  status: jobStatusSchema,
  priority: z.number(),
  resourceRef: z.string().nullable(),
  attempt: z.number(),
  maxAttempts: z.number(),
  queuedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  progressCurrent: z.number().nullable(),
  progressTotal: z.number().nullable(),
  progressUnit: z.string().nullable(),
  phase: z.string().nullable(),
  error: z.object({ message: z.string(), code: z.string().optional() }).nullable(),
  parentJobId: z.string().nullable(),
  correlationId: z.string(),
});
export type JobDto = z.infer<typeof jobSchema>;

export const jobListResponseSchema = z.object({ jobs: z.array(jobSchema) });
export type JobListResponse = z.infer<typeof jobListResponseSchema>;

export const eventSchema = z.object({
  id: z.string(),
  type: z.string(),
  occurredAt: z.string(),
  correlationId: z.string().nullable(),
  resourceRef: z.string().nullable(),
  jobId: z.string().nullable(),
  payload: z.unknown(),
});
export type EventDto = z.infer<typeof eventSchema>;

export const eventListResponseSchema = z.object({ events: z.array(eventSchema) });
export type EventListResponse = z.infer<typeof eventListResponseSchema>;

/** SN111: read-only count of held-back (suppressed/denied) actions since a moment. */
export const heldBackQuerySchema = z.object({ since: z.string().max(64).optional() });
export const heldBackGroupSchema = z.object({
  kind: z.enum(["job", "acquire", "import"]),
  jobType: z.string().nullable(),
  effectClass: z.string().nullable(),
  count: z.number().int().nonnegative(),
  latestAt: z.string(),
  latestReason: z.string().nullable(),
  latestMode: z.string().nullable(),
});
export const heldBackResponseSchema = z.object({
  since: z.string(),
  until: z.string(),
  total: z.number().int().nonnegative(),
  groups: z.array(heldBackGroupSchema),
  truncated: z.boolean(),
});
export type HeldBackResponse = z.infer<typeof heldBackResponseSchema>;
export type HeldBackGroupDto = z.infer<typeof heldBackGroupSchema>;

/** SN112: read-only preview of what starts once Observe is off. An unreadable section is unavailable, never 0. */
const unavailableSectionSchema = z.object({ available: z.literal(false) });
export const observeReleasePreviewQuerySchema = z.object({ since: z.string().max(64).optional() });
export const observeReleasePreviewResponseSchema = z.object({
  generatedAt: z.string(),
  heldBack: z.union([
    z.object({
      available: z.literal(true),
      since: z.string(),
      total: z.number().int().nonnegative(),
      groups: z.array(heldBackGroupSchema.pick({ kind: true, jobType: true, effectClass: true, count: true })),
      truncated: z.boolean(),
    }),
    unavailableSectionSchema,
  ]),
  jobs: z.union([
    z.object({
      available: z.literal(true),
      queued: z.number().int().nonnegative(),
      schedules: z.number().int().nonnegative(),
      groups: z.array(
        z.object({
          jobType: z.string(),
          queued: z.number().int().nonnegative(),
          schedules: z.number().int().nonnegative(),
          nextDueAt: z.string().nullable(),
        })
      ),
      truncated: z.boolean(),
    }),
    unavailableSectionSchema,
  ]),
  wanted: z.union([
    z.object({
      available: z.literal(true),
      dueNow: z.number().int().nonnegative(),
      activeCampaigns: z.number().int().nonnegative(),
      campaigns: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          type: z.string(),
          domain: z.string().nullable(),
          dueNow: z.number().int().nonnegative(),
          coolingDown: z.number().int().nonnegative(),
          queueBlocked: z.boolean(),
          truncated: z.boolean(),
        })
      ),
      truncated: z.boolean(),
    }),
    unavailableSectionSchema,
  ]),
  imports: z.union([
    z.object({
      available: z.literal(true),
      waiting: z.number().int().nonnegative(),
      oldestCompletedAt: z.string().nullable(),
      truncated: z.boolean(),
    }),
    unavailableSectionSchema,
  ]),
});
export type ObserveReleasePreviewResponse = z.infer<typeof observeReleasePreviewResponseSchema>;
