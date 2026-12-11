import { describe, expect, it } from "vitest";
import { isNewIssue } from "./periodical-new.js";

describe("new periodical issue", () => {
  const now = new Date("2026-11-06T12:00:00Z");
  it("is new for seven days after publication", () => {
    expect(isNewIssue("2026-11-02", now)).toBe(true);
    expect(isNewIssue("2026-10-20", now)).toBe(false);
  });
  it("ignores missing, broken and far-future dates", () => {
    expect(isNewIssue(null, now)).toBe(false);
    expect(isNewIssue("nope", now)).toBe(false);
    expect(isNewIssue("2027-01-01", now)).toBe(false);
  });
});
