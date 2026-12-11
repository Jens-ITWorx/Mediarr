import { describe, expect, it } from "vitest";
import { readRehuntJob, readRehuntReceipt, readRehuntResetReceipt, readRehuntOutcome, rehuntJobTerminal, startRehuntFlow, settleRehuntFlow } from "./recovery-rehunt-flow.js";

const job = () => ({ id: "job", type: "acquire.search", status: "succeeded", priority: 0, resourceRef: null,
  attempt: 1, maxAttempts: 1, queuedAt: "2026-11-07T12:00:00Z", startedAt: null, finishedAt: "2026-11-07T12:00:02Z",
  progressCurrent: null, progressTotal: null, progressUnit: null, phase: null, error: null, parentJobId: null, correlationId: "correlation" });

describe("Recovery re-hunt receipts and durable task tracking", () => {
  it("accepts only scoped coherent durable search outcomes, never generic task results", () => {
    const base = { jobId: "fixture-job", resourceRef: "movie:a", jobStatus: "succeeded", outcome: "unconfirmed", sentCount: 0, attemptCount: 0, resultCount: 0 };
    expect(readRehuntOutcome(base, "fixture-job", "movie:a").outcome).toBe("unconfirmed");
    for (const patch of [{ outcome: "sent", sentCount: 1 }, { outcome: "no_results", attemptCount: 1 }, { outcome: "suppressed" },
      { jobStatus: "running", outcome: "pending" }, { jobStatus: "failed" }, { jobStatus: "cancelled" }])
      expect(() => readRehuntOutcome({ ...base, ...patch }, "fixture-job", "movie:a")).not.toThrow();
    for (const patch of [{ jobId: "other" }, { resourceRef: "movie:b" }, { outcome: "sent" }, { outcome: "no_results" },
      { outcome: "no_results", attemptCount: 1, resultCount: 2 }, { outcome: "pending" }, { jobStatus: "running" },
      { jobStatus: "failed", outcome: "sent", sentCount: 1 }, { result: { sent: true } }, { sentCount: -1 }])
      expect(() => readRehuntOutcome({ ...base, ...patch }, "fixture-job", "movie:a")).toThrow();
    expect(() => readRehuntOutcome({ result: { sent: true } }, "fixture-job", "movie:a")).toThrow();
  });
  it("requires explicit admission for the requested resource", () => {
    expect(readRehuntReceipt({ queued: true, jobId: "job", resourceRef: "movie:a" }, "movie:a")).toEqual({ jobId: "job" });
    for (const value of [null, {}, { queued: true, jobId: "job", resourceRef: "movie:b" }, { queued: true, jobId: "", resourceRef: "movie:a" }])
      expect(() => readRehuntReceipt(value, "movie:a")).toThrow();
  });
  it("binds observed jobs to the exact receipt and acquisition type", () => {
    expect(readRehuntJob(job(), "job", "movie:a").status).toBe("succeeded");
    for (const value of [{ ...job(), id: "other" }, { ...job(), type: "library.import" }, { ...job(), resourceRef: "movie:b" }, { ...job(), status: "unknown" },
      { ...job(), finishedAt: null }, { ...job(), error: { message: "Contradictory completion" } }])
      expect(() => readRehuntJob(value, "job", "movie:a")).toThrow();
    expect(readRehuntJob({ ...job(), type: "books.acquire" }, "job", "book-work:a").type).toBe("books.acquire");
  });
  it("distinguishes terminal tasks without inventing an acquisition result", () => {
    for (const status of ["succeeded", "failed", "cancelled"]) expect(rehuntJobTerminal(status)).toBe(true);
    for (const status of ["queued", "running", "unknown"]) expect(rehuntJobTerminal(status)).toBe(false);
  });
  it("refuses duplicate or uncertain work on the same resource across release rows", () => {
    const flows = startRehuntFlow({}, "movie:a", "A");
    expect(() => startRehuntFlow(flows, "movie:a", "Another release")).toThrow();
    expect(() => startRehuntFlow(flows, "movie:a", "Reset", true)).toThrow();
    expect(startRehuntFlow(flows, "movie:b", "B")["movie:b"]?.stage).toBe("dispatching");
  });
  it("requires exact target evidence for a reset", () => {
    expect(() => readRehuntResetReceipt({ resourceRef: "movie:a", cleared: true }, "movie:a")).not.toThrow();
    for (const value of [{ cleared: true }, { cleared: false, resourceRef: "movie:a" }, { cleared: true, resourceRef: "movie:b" }])
      expect(() => readRehuntResetReceipt(value, "movie:a")).toThrow();
  });
  it("settles the same operation after navigation without discarding its receipt or unknown outcome", () => {
    const flows = startRehuntFlow({}, "movie:a", "A", false, "operation-a");
    const settled = settleRehuntFlow(flows, "movie:a", "operation-a", { resourceRef: "movie:a", title: "A", stage: "tracking", jobId: "job" });
    expect(settled?.["movie:a"]).toMatchObject({ operationId: "operation-a", stage: "tracking", jobId: "job" });
    expect(settleRehuntFlow(flows, "movie:a", "operation-a", { resourceRef: "movie:a", title: "A", stage: "unknown" })?.["movie:a"]?.stage).toBe("unknown");
    expect(settleRehuntFlow(startRehuntFlow({}, "movie:a", "A", true, "reset-a"), "movie:a", "reset-a", null)).toEqual({});
  });
  it("never recreates purged data or overwrites another operation with a late receipt", () => {
    const replacement = startRehuntFlow({}, "movie:a", "Replacement", false, "operation-b");
    const result = { resourceRef: "movie:a", title: "A", stage: "tracking" as const, jobId: "old-job" };
    expect(settleRehuntFlow(undefined, "movie:a", "operation-a", result)).toBeUndefined();
    expect(settleRehuntFlow({}, "movie:a", "operation-a", result)).toEqual({});
    expect(settleRehuntFlow(replacement, "movie:a", "operation-a", result)).toBe(replacement);
    expect(settleRehuntFlow(replacement, "movie:a", "operation-a", null)).toBe(replacement);
  });
});
