import { describe, expect, it } from "vitest";
import { jobFeedbackRefetchInterval } from "./JobFeedback.js";

describe("JobFeedback polling (audit W18)", () => {
  it("polls a live job, stops when it is terminal and stops on a read error", () => {
    expect(jobFeedbackRefetchInterval({ state: { status: "pending" } })).toBe(2000);
    expect(
      jobFeedbackRefetchInterval({ state: { status: "success", data: { status: "running" } } })
    ).toBe(2000);
    for (const terminal of ["succeeded", "failed", "cancelled"]) {
      expect(
        jobFeedbackRefetchInterval({ state: { status: "success", data: { status: terminal } } })
      ).toBe(false);
    }
    expect(
      jobFeedbackRefetchInterval({ state: { status: "error", data: { status: "running" } } })
    ).toBe(false);
  });
});
