import { describe, expect, it } from "vitest";
import { boundedRegexExec, boundedRegexTest, boundedRegexTestResult } from "./safe-regex.js";

// re2-wasm has a fixed 16 MB heap and never frees an expression by itself: compiling per call ran
// out of memory after enough releases, and every configured regex then read as rejected.
describe("bounded regex reuse", () => {
  it("keeps answering after far more evaluations than the heap could hold compiled copies", () => {
    for (let i = 0; i < 50_000; i++)
      expect(boundedRegexTest("\\b(remux|bdremux)\\b", `Film.2020.REMUX.${i}`, "i")).toBe(true);
    expect(boundedRegexTestResult("x265|hevc", "Film.2020.1080p.x264", "i")).toBe(false);
  });

  it("evicts and frees beyond the bound and still compiles new patterns", () => {
    for (let i = 0; i < 2_000; i++) expect(boundedRegexTest(`group${i}$`, `Film-group${i}`)).toBe(true);
    expect(boundedRegexTest("group0$", "Film-group0")).toBe(true);
  });

  it("starts a reused global expression at the beginning every time", () => {
    expect(boundedRegexExec("a", "aaa", "g")?.index).toBe(0);
    expect(boundedRegexExec("a", "aaa", "g")?.index).toBe(0);
  });

  it("remembers a rejected pattern as rejected", () => {
    expect(boundedRegexTestResult("(unclosed", "x")).toBeNull();
    expect(boundedRegexTestResult("(unclosed", "x")).toBeNull();
  });
});
