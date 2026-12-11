/** Public own-job retry review. A URL or notification never supplies replay payloads or authority. */
export interface PushJobRetryPreview { jobId: string; type: string; status: "queued" | "running" | "succeeded" | "failed" | "cancelled"; reviewToken: string | null; retryAllowed: boolean; reason: "ready" | "not-failed" | "unsupported-job" | "active-work" | "mode-blocked"; expiresAt: string | null }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export function readPushJobRetryPreview(value: unknown, expectedId: string): PushJobRetryPreview | null {
  if (!record(value) || value.jobId !== expectedId || typeof value.type !== "string" || !value.type || value.type.length > 256 || !["queued", "running", "succeeded", "failed", "cancelled"].includes(String(value.status)) || typeof value.retryAllowed !== "boolean" || value.reviewToken !== null && (typeof value.reviewToken !== "string" || !/^\d{13}\.[a-f0-9]{64}$/.test(value.reviewToken)) || !["ready", "not-failed", "unsupported-job", "active-work", "mode-blocked"].includes(String(value.reason)) || value.expiresAt !== null && (typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt)))) return null;
  if (value.retryAllowed && (value.status !== "failed" || !value.reviewToken || !value.expiresAt || value.reason !== "ready") || !value.retryAllowed && (value.reviewToken !== null || value.expiresAt !== null || value.reason === "ready")) return null;
  return value as unknown as PushJobRetryPreview;
}
