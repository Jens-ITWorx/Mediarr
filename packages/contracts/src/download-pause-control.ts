import { z } from "zod";

export const downloadPauseControlParamsSchema = z.object({ grabId: z.string().uuid() }).strict();
const action = z.enum(["pause", "resume"]);
const state = z.enum(["queued", "downloading", "paused", "completed", "failed", "unknown"]);
export const downloadPauseControlRequestSchema = z.object({
  action, snapshot: z.string().regex(/^[a-f0-9]{64}$/), reviewedAt: z.string().datetime(),
}).strict();
export const downloadPauseControlReadSchema = z.object({
  grabId: z.string().uuid(), resourceRef: z.string().nullable(), state,
  action: action.nullable(), snapshot: z.string().regex(/^[a-f0-9]{64}$/).nullable(), reviewedAt: z.string().datetime(),
  blockedReason: z.enum(["unsupported", "unavailable", "terminal", "identity_unproven"]).nullable(),
}).strict().refine(value => value.blockedReason === null ? value.snapshot !== null &&
  (value.state === "paused" ? value.action === "resume" : ["queued", "downloading"].includes(value.state) && value.action === "pause") : value.action === null && value.snapshot === null,
  "Inconsistent download control review");
export const downloadPauseControlReceiptSchema = z.object({
  grabId: z.string().uuid(), action, outcome: z.enum(["confirmed", "unconfirmed"]), state,
}).strict().refine(value => value.outcome !== "confirmed" || (value.action === "pause" ? value.state === "paused" : ["queued", "downloading"].includes(value.state)),
  "Inconsistent download control acknowledgement");
export type DownloadPauseControlRead = z.infer<typeof downloadPauseControlReadSchema>;
export type DownloadPauseControlRequest = z.infer<typeof downloadPauseControlRequestSchema>;

/**
 * FE101: one reviewed global pause/resume over the existing per-download control. The review lists
 * each active download's own per-download evidence; apply replays exactly those reviews through
 * the per-download path. It never removes a download and is refused under Observe.
 */
export const downloadGlobalPauseQuerySchema = z.object({ action }).strict();
export const downloadGlobalPauseReviewSchema = z.object({
  action,
  items: z.array(z.object({
    grabId: z.string().uuid(), title: z.string().max(1024), state,
    snapshot: z.string().regex(/^[a-f0-9]{64}$/), reviewedAt: z.string().datetime(),
  }).strict()).max(100),
  /** active downloads that cannot take this action (already in that state, unsupported, client down, identity unproven) */
  notApplicable: z.number().int().min(0),
  /** more active downloads exist than one review covers */
  truncated: z.boolean(),
}).strict();
export const downloadGlobalPauseRequestSchema = z.object({
  action,
  items: z.array(z.object({ grabId: z.string().uuid(), snapshot: z.string().regex(/^[a-f0-9]{64}$/), reviewedAt: z.string().datetime() }).strict()).min(1).max(100),
}).strict();
export const downloadGlobalPauseReceiptSchema = z.object({
  action,
  results: z.array(z.object({ grabId: z.string().uuid(), outcome: z.enum(["confirmed", "unconfirmed", "changed"]) }).strict()).max(100),
}).strict();
export type DownloadGlobalPauseReview = z.infer<typeof downloadGlobalPauseReviewSchema>;
export type DownloadGlobalPauseRequest = z.infer<typeof downloadGlobalPauseRequestSchema>;
