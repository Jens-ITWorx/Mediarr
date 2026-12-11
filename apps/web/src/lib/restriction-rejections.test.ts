import { describe, expect, it } from "vitest";
import { parseRuleRejections } from "./restriction-rejections.js";

describe("ST036 recent rejections per rule", () => {
  const row = {
    title: "Bad.Group.1080p",
    indexers: ["Alpha", 3],
    decidedAt: "2026-11-08T00:00:00.000Z",
    resourceRef: "movie:2",
    reason: "rejected_text_matched",
  };

  it("reads a well-formed answer and drops non-text indexers", () => {
    expect(parseRuleRejections({ windowDays: 30, scannedSnapshots: 1, truncated: false, rejections: [row] })).toEqual({
      windowDays: 30,
      scannedSnapshots: 1,
      truncated: false,
      rejections: [{ ...row, indexers: ["Alpha"] }],
    });
  });

  it("refuses an answer it cannot read", () => {
    expect(parseRuleRejections(null)).toBeNull();
    expect(parseRuleRejections({ windowDays: 30, scannedSnapshots: 1, truncated: false, rejections: [{ ...row, reason: "other" }] })).toBeNull();
    expect(parseRuleRejections({ windowDays: 30, rejections: [] })).toBeNull();
  });
});
