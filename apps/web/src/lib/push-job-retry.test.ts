import { expect, it } from "vitest";
import { readPushJobRetryPreview } from "./push-job-retry.js";
const jobId = "11111111-2222-4333-8444-555555555555";
it("requires failed-own-job ready evidence with a bounded review token and expiry", () => {
  const value = { jobId, type: "acquire.search", status: "failed", retryAllowed: true, reason: "ready", reviewToken: `1234567890123.${"a".repeat(64)}`, expiresAt: "2026-11-16T10:00:00.000Z" };
  expect(readPushJobRetryPreview(value, jobId)?.retryAllowed).toBe(true);
  expect(readPushJobRetryPreview({ ...value, jobId: "foreign" }, jobId)).toBeNull();
  expect(readPushJobRetryPreview({ ...value, status: "running" }, jobId)).toBeNull();
  expect(readPushJobRetryPreview({ ...value, reviewToken: null }, jobId)).toBeNull();
  expect(readPushJobRetryPreview({ ...value, reason: "mode-blocked" }, jobId)).toBeNull();
  expect(readPushJobRetryPreview({ ...value, reason: "unsupported-job", retryAllowed: false, reviewToken: null, expiresAt: null }, jobId)?.retryAllowed).toBe(false);
});
