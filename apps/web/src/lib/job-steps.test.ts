import { describe, expect, it } from "vitest";
import { jobSteps, recordJobPhase } from "./job-steps.js";

describe("VI091 job steps", () => {
  it("records each new phase once, in order", () => {
    let seen: string[] = [];
    for (const phase of ["Scanning", "Scanning", null, "Matching", "Importing"]) seen = recordJobPhase(seen, phase);
    expect(seen).toEqual(["Scanning", "Matching", "Importing"]);
    expect(recordJobPhase(["A", "B"], "A")).toEqual(["B", "A"]);
  });
  it("marks earlier steps done and the last one by status", () => {
    const seen = ["Scanning", "Matching"];
    expect(jobSteps(seen, "running").map((s) => s.state)).toEqual(["done", "current"]);
    expect(jobSteps(seen, "succeeded").map((s) => s.state)).toEqual(["done", "done"]);
    expect(jobSteps(seen, "failed").map((s) => s.state)).toEqual(["done", "failed"]);
    expect(jobSteps([], "running")).toEqual([]);
  });
});
