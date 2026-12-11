import { describe, expect, it } from "vitest";
import { parseFailurePatterns, patternText } from "./failure-patterns.js";

const p = { source: "indexer", id: "i1", name: "Tracker", total: 4, failed: 3, latestFailureAt: null, latestReason: null, flagged: true };

describe("failure patterns (OP078)", () => {
  it("reads consistent patterns and refuses a flag the counts do not support", () => {
    expect(parseFailurePatterns({ since: "x", patterns: [p] }).patterns).toHaveLength(1);
    expect(() => parseFailurePatterns({ since: "x", patterns: [{ ...p, failed: 1 }] })).toThrow();
    expect(() => parseFailurePatterns({ since: "x", patterns: [{ ...p, failed: 5 }] })).toThrow();
    expect(() => parseFailurePatterns({ since: "x", patterns: [{ ...p, source: "other" }] })).toThrow();
    expect(patternText(p as never)).toContain("Tracker");
  });
});
