import { z } from "zod";

const count = z.number().int().nonnegative();
/** A narrow durable-evidence receipt, never a generic job result or proof of import. */
export const recoveryRehuntOutcomeSchema = z.object({
  jobId: z.string().min(1).max(200).refine(value => !!value.trim()),
  resourceRef: z.string().min(1).max(1000),
  jobStatus: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  outcome: z.enum(["pending", "sent", "no_results", "suppressed", "unconfirmed"]),
  sentCount: count,
  attemptCount: count,
  resultCount: count,
}).strict().refine(value => {
  if (value.jobStatus === "queued" || value.jobStatus === "running") return value.outcome === "pending";
  if (value.outcome === "pending") return false;
  if (value.outcome === "sent") return value.jobStatus === "succeeded" && value.sentCount > 0;
  if (value.outcome === "no_results") return value.jobStatus === "succeeded" && value.sentCount === 0 && value.attemptCount > 0 && value.resultCount === 0;
  if (value.outcome === "suppressed") return value.jobStatus === "succeeded" && value.sentCount === 0;
  return true;
}, "Inconsistent re-hunt outcome receipt");
export type RecoveryRehuntOutcome = z.infer<typeof recoveryRehuntOutcomeSchema>;
