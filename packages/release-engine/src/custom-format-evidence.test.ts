import { describe, expect, it } from "vitest";
import {
  evaluateFormat,
  scoreFormats,
  type CFCondition,
  type CFExpression,
  type CustomFormatSpec,
} from "./formats.js";
import { parseRelease } from "./parser.js";

const title = "Dune.2021.1080p.WEB-DL-GRP";
const parsed = parseRelease(title);
const unknownCodec: CFExpression = {
  op: "condition",
  condition: { type: "videoCodec", codecs: ["x265"] },
};
const matchedTitle: CFExpression = {
  op: "condition",
  condition: { type: "title", patterns: ["Dune"] },
};
const unmatchedTitle: CFExpression = {
  op: "condition",
  condition: { type: "title", patterns: ["Absent"] },
};
const spec = (expression: CFExpression): CustomFormatSpec => ({
  version: 2,
  conditions: [],
  expression,
});
const evaluate = (expression: CFExpression) =>
  evaluateFormat(spec(expression), parsed, title, 1000);

describe("four-state custom format evidence", () => {
  it.each<CFCondition>([
    { type: "hdr", formats: ["DV"] },
    { type: "language", languages: ["french"] },
    { type: "edition", editions: ["extended"] },
    { type: "audioCodec", codecs: ["truehd"] },
  ])("treats an absent optional $type tag as known-empty even for penalty scores", (condition) => {
    const expression: CFExpression = { op: "condition", condition };
    expect(evaluate(expression)).toMatchObject({
      valid: true, matched: false, tree: { status: "not-matched" },
    });
    expect(evaluate({ op: "not", node: expression }).tree?.status).toBe("matched");
    const format = { id: "penalty", name: "Optional tag", spec: spec(expression) };
    expect(scoreFormats([format], { penalty: -100 }, parsed, title, 1000)).toMatchObject({
      totalScore: 0, matches: [], invalidFormats: [],
    });
  });

  it.each([
    { name: "source", condition: { type: "source", sources: ["webdl"] } },
    { name: "resolution", condition: { type: "resolution", resolutions: [1080] } },
    { name: "releaseGroup", condition: { type: "releaseGroup", patterns: ["GRP"] } },
    { name: "videoCodec", condition: { type: "videoCodec", codecs: ["x265"] } },
    { name: "year", condition: { type: "year", minYear: 2000 } },
    { name: "size", condition: { type: "size", minBytes: 100 } },
  ] as { name: string; condition: CFCondition }[])(
    "classifies absent $name metadata as unknown rather than a broken format",
    ({ condition }) => {
      const result = evaluateFormat(
        spec({ op: "condition", condition }),
        parseRelease("Dune"),
        "Dune",
        null
      );
      expect(result).toMatchObject({ valid: true, matched: false });
      expect(result.tree?.status).toBe("unknown-evidence");
    }
  );

  it("classifies absent release metadata as unknown evidence, not invalid configuration", () => {
    const result = evaluate(unknownCodec);
    expect(result).toMatchObject({
      matched: false,
      valid: true,
      tree: { status: "unknown-evidence", reason: "Missing videoCodec evidence" },
    });
    expect(result.conditions[0]).toMatchObject({ passed: false, status: "unknown-evidence" });
  });

  it("keeps unknown evidence unknown through both NOT forms", () => {
    expect(evaluate({ op: "not", node: unknownCodec }).tree?.status).toBe("unknown-evidence");
    expect(
      evaluate({
        op: "condition",
        condition: { type: "videoCodec", codecs: ["x265"], negate: true },
      }).tree?.status
    ).toBe("unknown-evidence");
  });

  it("uses known siblings to resolve AND and OR without masking invalid definitions", () => {
    expect(evaluate({ op: "any", nodes: [matchedTitle, unknownCodec] })).toMatchObject({
      matched: true,
      valid: true,
      tree: { status: "matched" },
    });
    expect(evaluate({ op: "all", nodes: [unmatchedTitle, unknownCodec] })).toMatchObject({
      matched: false,
      valid: true,
      tree: { status: "not-matched" },
    });
    expect(evaluate({ op: "all", nodes: [matchedTitle, unknownCodec] }).tree?.status).toBe(
      "unknown-evidence"
    );
    expect(evaluate({ op: "any", nodes: [unmatchedTitle, unknownCodec] }).tree?.status).toBe(
      "unknown-evidence"
    );
    const invalid = evaluateFormat(
      spec({
        op: "any",
        nodes: [matchedTitle, { op: "condition", condition: { type: "title", patterns: ["["] } }],
      }),
      parsed,
      title,
      1000
    );
    expect(invalid).toMatchObject({ matched: false, valid: false, tree: { status: "invalid" } });
  });

  it("withholds positive bonuses and fails closed for negative safety scores", () => {
    const format = { id: "codec", name: "Codec", spec: spec(unknownCodec) };
    expect(scoreFormats([format], { codec: 100 }, parsed, title, 1000)).toMatchObject({
      totalScore: 0,
      invalidFormats: [],
    });
    const negative = scoreFormats([format], { codec: -100 }, parsed, title, 1000);
    expect(negative.totalScore).toBe(0);
    expect(negative.invalidFormats[0]).toContain("unknown evidence");
  });
});
