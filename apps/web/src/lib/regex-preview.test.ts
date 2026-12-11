import { describe, expect, it } from "vitest";
import { regexIsValid, regexPreview, specPatterns } from "./regex-preview.js";

describe("live regex preview (ST026)", () => {
  it("flags an invalid pattern at once", () => {
    expect(regexIsValid("(2160p")).toBe(false);
    expect(regexPreview("(2160p", "Dune 2160p").valid).toBe(false);
    expect(regexPreview("", "Dune").valid).toBe(true);
  });
  it("splits the sample into matched and unmatched parts, case-insensitively", () => {
    expect(regexPreview("web-?dl", "Dune.2021.2160p.WEB-DL.x265").segments).toEqual([
      { text: "Dune.2021.2160p.", match: false },
      { text: "WEB-DL", match: true },
      { text: ".x265", match: false },
    ]);
    expect(regexPreview("\\d{4}", "a 2021 b 1999").segments.filter((s) => s.match).map((s) => s.text)).toEqual(["2021", "1999"]);
    expect(regexPreview("x?", "abc")).toEqual({ valid: true, matched: false, segments: [{ text: "abc", match: false }] });
  });
  it("collects title and release-group patterns from flat and nested specs", () => {
    const spec = {
      conditions: [{ type: "title", patterns: ["remux"] }, { type: "size", minBytes: 1 }],
      expression: { op: "or", children: [{ type: "releaseGroup", patterns: ["FGT", ""] }] },
    };
    expect(specPatterns(spec)).toEqual([
      { type: "title", pattern: "remux" },
      { type: "releaseGroup", pattern: "FGT" },
    ]);
  });
});
