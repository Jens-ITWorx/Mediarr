import { describe, expect, it } from "vitest";
import { cadenceOf, medianIssueGapDays, nextIssueExpectation, yearSummaries, publicationCadence } from "./periodical-rhythm.js";

const monthly = ["2026-07-12", "2026-08-12", "2026-09-12", "2026-10-12"];

describe("periodical rhythm", () => {
  it("reads the usual gap and names the rhythm", () => {
    expect(medianIssueGapDays(monthly)).toBe(31);
    expect(cadenceOf(medianIssueGapDays(monthly))).toBe("monthly");
    expect(cadenceOf(7)).toBe("weekly");
    expect(cadenceOf(91)).toBe("quarterly");
    expect(cadenceOf(45)).toBeNull();
    expect(medianIssueGapDays(["2026-10-01", "2026-11-01"])).toBeNull();
  });

  it("expects the next issue and flags it five days late", () => {
    const onTime = nextIssueExpectation(monthly, Date.parse("2026-11-10"));
    expect(onTime?.cadence).toBe("monthly");
    expect(new Date(onTime!.expectedAt).toISOString().slice(0, 10)).toBe("2026-11-12");
    expect(onTime?.late).toBe(false);
    expect(nextIssueExpectation(monthly, Date.parse("2026-11-20"))?.late).toBe(true);
    expect(nextIssueExpectation(["2026-01-01", "2026-03-15", "2026-03-20"], Date.now())).toBeNull();
  });

  it("summarises listed issues per year", () => {
    const summary = yearSummaries([
      { publishedAt: "2025-01-05", fileAssetId: "a" },
      { publishedAt: "2025-02-05", fileAssetId: null },
      { publishedAt: "2026-01-05", fileAssetId: "b" },
      { publishedAt: null, fileAssetId: "c" },
    ]);
    expect(summary.get(2025)).toEqual({ have: 1, total: 2 });
    expect(summary.get(2026)).toEqual({ have: 1, total: 1 });
    expect(summary.size).toBe(2);
  });

  it("labels a list card only when the rhythm is known (OM112)", () => {
    expect(publicationCadence(["2026-03-01", "2026-02-01", "2026-01-01", "2025-12-01"])).toBe("monthly");
    expect(publicationCadence(undefined)).toBeNull();
    expect(publicationCadence(["2026-03-01", "2026-02-01"])).toBeNull();
    expect(publicationCadence(["2026-01-01", "2026-03-15", "2026-03-20"])).toBeNull();
  });
});
