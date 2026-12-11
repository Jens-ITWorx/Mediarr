import { jobSchema, recoveryRehuntOutcomeSchema, type JobDto, type RecoveryRehuntOutcome } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export interface RehuntTracking {
  resourceRef: string;
  title: string;
  stage: "dispatching" | "unknown" | "tracking" | "resetting" | "reset-unknown";
  jobId?: string;
  operationId?: string;
}
export type RehuntFlows = Record<string, RehuntTracking>;

/** The receipt binds the queued job to this exact requested resource; enqueue is not completion. */
export function readRehuntReceipt(value: unknown, resourceRef: string): { jobId: string } {
  if (!object(value) || value.queued !== true || value.resourceRef !== resourceRef || !text(value.jobId))
    throw new Error(t("recoveryFlow.invalidEvidence"));
  return { jobId: value.jobId };
}

export function readRehuntResetReceipt(value: unknown, resourceRef: string): void {
  if (!object(value) || value.cleared !== true || value.resourceRef !== resourceRef)
    throw new Error(t("recoveryFlow.invalidEvidence"));
}

/** Older admission stores the resource in the payload, not JobDto.resourceRef. Reject foreign non-null refs. */
export function readRehuntJob(value: unknown, jobId: string, resourceRef: string): JobDto {
  const parsed = jobSchema.safeParse(value);
  const type = resourceRef.startsWith("book-") ? "books.acquire" : "acquire.search";
  if (!parsed.success || parsed.data.id !== jobId || parsed.data.type !== type ||
      (parsed.data.resourceRef !== null && parsed.data.resourceRef !== resourceRef) ||
      (rehuntJobTerminal(parsed.data.status) && (!parsed.data.finishedAt || !Number.isFinite(Date.parse(parsed.data.finishedAt)))) ||
      (parsed.data.status === "succeeded" && parsed.data.error !== null))
    throw new Error(t("recoveryFlow.invalidEvidence"));
  return parsed.data;
}

export function rehuntJobTerminal(status: string): boolean {
  return ["succeeded", "failed", "cancelled"].includes(status);
}

/** Only the server's scoped durable evidence may describe what the search actually dispatched. */
export function readRehuntOutcome(value: unknown, jobId: string, resourceRef: string): RecoveryRehuntOutcome {
  const parsed = recoveryRehuntOutcomeSchema.safeParse(value);
  if (!parsed.success || parsed.data.jobId !== jobId || parsed.data.resourceRef !== resourceRef)
    throw new Error(t("recoveryFlow.invalidEvidence"));
  return parsed.data;
}

/** Shared across rows and normal route remounts: one resource cannot dispatch duplicate recovery work. */
export function startRehuntFlow(flows: RehuntFlows, resourceRef: string, title: string, reset = false, operationId?: string): RehuntFlows {
  if (flows[resourceRef]) throw new Error(t("recoveryFlow.reviewRequired"));
  return { ...flows, [resourceRef]: { resourceRef, title, stage: reset ? "resetting" : "dispatching", ...(operationId ? { operationId } : {}) } };
}

/** A late response may settle its own cache entry, never recreate a purged or replacement operation. */
export function settleRehuntFlow(flows: RehuntFlows | undefined, resourceRef: string, operationId: string, next: RehuntTracking | null): RehuntFlows | undefined {
  if (!flows || flows[resourceRef]?.operationId !== operationId) return flows;
  if (next && next.resourceRef !== resourceRef) throw new Error(t("recoveryFlow.invalidEvidence"));
  const settled = { ...flows };
  if (next) settled[resourceRef] = { ...next, operationId };
  else delete settled[resourceRef];
  return settled;
}
