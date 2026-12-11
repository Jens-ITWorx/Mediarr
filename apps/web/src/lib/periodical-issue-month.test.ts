import { describe, expect, it } from "vitest";
import { periodicalIssueMonth } from "./periodical-issue-month.js";

describe("periodical issue month (VI048)", () => {
  it("labels an issue by month and year", () => {
    expect(periodicalIssueMonth("2026-11-03", "en")).toBe("Nov 2026");
    expect(periodicalIssueMonth("2026-01", "en")).toBe("Jan 2026");
    expect(periodicalIssueMonth("2026-11-03T00:00:00Z", "nl")).toMatch(/nov.*2026/);
  });
  it("gives nothing for unknown or impossible dates", () => {
    expect(periodicalIssueMonth(null)).toBeNull();
    expect(periodicalIssueMonth("soon")).toBeNull();
    expect(periodicalIssueMonth("2026-13-01")).toBeNull();
  });
});
