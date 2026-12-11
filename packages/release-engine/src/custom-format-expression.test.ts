import { describe, expect, it } from "vitest";
import {
  evaluateFormat,
  scoreFormats,
  validateCustomFormatSpec,
  type CFExpression,
  type CustomFormatSpec,
} from "./formats.js";
import { parseRelease } from "./parser.js";
import type { Db } from "@mediarr/database";
import type { ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionPolicy } from "./decision.js";

const title = "Dune.2021.1080p.WEBDL.x265-GRP";
const parsed = parseRelease(title);
const leaf = (pattern: string): CFExpression => ({
  op: "condition",
  condition: { type: "title", patterns: [pattern] },
});
const expression = (node: CFExpression): CustomFormatSpec => ({
  conditions: [],
  version: 2,
  expression: node,
});
const evaluate = (node: CFExpression) => evaluateFormat(expression(node), parsed, title, 1000);

describe("bounded custom format expressions", () => {
  it.each([
    [false, false, false, false],
    [false, true, false, true],
    [true, false, false, true],
    [true, true, true, true],
  ])("ALL/ANY truth table %s,%s", (a, b, all, any) => {
    const nodes = [leaf(a ? "Dune" : "missing-a"), leaf(b ? "Dune" : "missing-b")];
    expect(evaluate({ op: "all", nodes }).matched).toBe(all);
    expect(evaluate({ op: "any", nodes }).matched).toBe(any);
    expect(evaluate({ op: "not", node: { op: "all", nodes } }).matched).toBe(!all);
    expect(evaluate({ op: "not", node: { op: "any", nodes } }).matched).toBe(!any);
  });
  it("preserves nested tree explanations and AND between OR groups", () => {
    const result = evaluate({
      op: "all",
      nodes: [
        { op: "any", nodes: [leaf("Dune"), leaf("Other")] },
        { op: "not", node: leaf("Other") },
      ],
    });
    expect(result.valid).toBe(true);
    expect(result.matched).toBe(true);
    expect(result.tree?.children?.[0]?.children).toHaveLength(2);
    expect(result.conditions).toHaveLength(3);
  });
  it("never lets NOT or positive siblings mask an invalid regex", () => {
    for (const node of [
      { op: "not", node: leaf("[") },
      { op: "any", nodes: [leaf("Dune"), leaf("[")] },
    ] as CFExpression[]) {
      const result = evaluate(node);
      expect(result.valid).toBe(false);
      expect(result.matched).toBe(false);
      expect(result.tree?.reason).toContain("pattern");
    }
  });
  it("treats oversized evaluation input as invalid before applying NOT", () => {
    const result = evaluateFormat(
      expression({ op: "not", node: leaf("missing") }),
      parsed,
      "x".repeat(16385),
      1000
    );
    expect(result.valid).toBe(false);
    expect(result.matched).toBe(false);
  });
  it("keeps missing typed evidence unknown through NOT and resolves a known OR match", () => {
    const condition = { type: "size" as const, minBytes: 2000, negate: true };
    expect(evaluateFormat({ conditions: [condition] }, parsed, title, null).matched).toBe(true);
    for (const node of [
      { op: "condition", condition },
      { op: "not", node: { op: "condition", condition: { type: "size", minBytes: 1 } } },
    ] as CFExpression[]) {
      const result = evaluateFormat(expression(node), parsed, title, null);
      expect(result.valid).toBe(true);
      expect(result.matched).toBe(false);
      expect(result.tree?.status).toBe("unknown-evidence");
    }
    expect(
      evaluateFormat(
        expression({
          op: "any",
          nodes: [
            leaf("Dune"),
            { op: "condition", condition: { type: "language", languages: ["english"] } },
          ],
        }),
        parsed,
        title,
        null
      )
    ).toMatchObject({ valid: true, matched: true, tree: { status: "matched" } });
  });
  it("bounds expression complexity and rejects malformed versions or conditions", () => {
    let deep = leaf("Dune");
    for (let i = 0; i < 12; i++) deep = { op: "not", node: deep };
    for (const value of [
      expression(deep),
      expression({ op: "any", nodes: Array.from({ length: 128 }, () => leaf("Dune")) }),
      { version: 2, conditions: [leaf("Dune")], expression: leaf("Dune") },
      { conditions: [{ type: "title", patterns: [] }] },
      { conditions: [{ type: "size", minBytes: 10, maxBytes: 1 }] },
      { conditions: [{ type: "title", patterns: ["x".repeat(1025)] }] },
      { conditions: [], version: 3 },
      { conditions: [], expression: leaf("Dune") },
    ])
      expect(() => validateCustomFormatSpec(value)).toThrow();
  });
  it("retains valid legacy AND/negate matching", () => {
    const spec: CustomFormatSpec = {
      conditions: [
        { type: "title", patterns: ["Dune", "Other"] },
        { type: "resolution", resolutions: [720], negate: true },
      ],
    };
    expect(evaluateFormat(spec, parsed, title, null)).toMatchObject({ matched: true, valid: true });
  });
  it.each([
    { type: "source", sources: ["typo"] },
    { type: "resolution", resolutions: [999] },
    { type: "videoCodec", codecs: ["hevc"] },
    { type: "audioCodec", codecs: ["AAC-typo"] },
    { type: "hdr", formats: ["hdr10"] },
    { type: "edition", editions: ["director"] },
    { type: "language", languages: ["eng"] },
  ])("rejects unknown v2 typed vocabulary under NOT: $type", (condition) => {
    const spec = expression({ op: "not", node: { op: "condition", condition } } as CFExpression);
    expect(() => validateCustomFormatSpec(spec)).toThrow("canonical parsed vocabulary");
    expect(evaluateFormat(spec, parsed, title, 1000)).toMatchObject({
      valid: false,
      matched: false,
    });
    expect(() => validateCustomFormatSpec({ conditions: [condition] })).not.toThrow();
  });
});

describe("scored custom format integrity", () => {
  const formats = [{ id: "good", name: "Good", spec: expression(leaf("Dune")) }];
  it("reports missing positive and negative references but permits zero-weight references", () => {
    for (const score of [-100, 100])
      expect(scoreFormats(formats, { absent: score }, parsed, title, null).invalidFormats).toEqual([
        "Scored custom format absent is missing",
      ]);
    expect(scoreFormats(formats, { absent: 0, good: 20 }, parsed, title, null)).toMatchObject({
      totalScore: 20,
      invalidFormats: [],
    });
  });
  it("invalid specs or data cannot silently erase a penalty", () => {
    const invalid = [
      {
        id: "bad",
        name: "Penalty",
        spec: expression({
          op: "not",
          node: { op: "condition", condition: { type: "size", minBytes: 1 } },
        }),
      },
    ];
    expect(scoreFormats(invalid, { bad: -100 }, parsed, title, null).invalidFormats[0]).toContain(
      "unknown evidence"
    );
    expect(scoreFormats(invalid, { bad: 0 }, parsed, title, null).invalidFormats).toEqual([]);
  });
  it("applies only the declared domain and rejects unknown scope context", () => {
    const scoped = formats.map((format) => ({ ...format, mediaDomains: ["movie"] }));
    expect(scoreFormats(scoped, { good: -100 }, parsed, title, null, "movie").totalScore).toBe(
      -100
    );
    expect(scoreFormats(scoped, { good: -100 }, parsed, title, null, "series")).toMatchObject({
      totalScore: 0,
      invalidFormats: [],
    });
    expect(scoreFormats(scoped, { good: -100 }, parsed, title, null).invalidFormats[0]).toContain(
      "requires a media domain"
    );
    expect(
      scoreFormats(
        formats.map((format) => ({ ...format, mediaDomains: ["movies"] })),
        { good: -100 },
        parsed,
        title,
        null,
        "movie"
      ).invalidFormats[0]
    ).toContain("invalid media scope");
  });
  it("rejects release decisions when a scored negative format is unavailable", () => {
    const policy: DecisionPolicy = {
      profileId: "fixture",
      allowedQualities: ["WEBDL-1080p"],
      cutoff: "WEBDL-1080p",
      upgradesAllowed: true,
      minFormatScore: 0,
      cutoffFormatScore: null,
      formatScores: { missingPenalty: -100 },
      sizeLimits: {},
      minimumSeeders: 0,
      delay: {
        preferredProtocol: "either",
        torrentDelayMinutes: 0,
        usenetDelayMinutes: 0,
        bypassAboveFormatScore: null,
      },
      formats: [],
    };
    const group: ReleaseGroup = {
      key: "fixture",
      title,
      sizeBytes: 1000,
      infohash: null,
      bestSeeders: 10,
      sources: [
        {
          indexerId: "fixture",
          indexerName: "Fixture",
          title,
          guid: "fixture",
          downloadUrl: null,
          magnetUrl: null,
          infohash: null,
          sizeBytes: 1000,
          publishDate: null,
          seeders: 10,
          leechers: 0,
          categories: [],
          flags: [],
          protocol: "torrent",
        },
      ],
    };
    // evaluate() is pure; no database method is invoked (decide() persists snapshots separately).
    const decision = new DecisionEngine({} as Db).evaluate(
      [group],
      { resourceRef: "movie:fixture", domain: "movie", title: "Dune", year: 2021 },
      policy
    )[0]!;
    expect(decision.accepted).toBe(false);
    expect(decision.rejections).toEqual(["Scored custom format missingPenalty is missing"]);
  });
});
