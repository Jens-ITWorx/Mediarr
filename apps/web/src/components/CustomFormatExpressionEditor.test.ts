import { expect, it } from "vitest";
import { expressionLeaves, legacyExpression } from "../lib/custom-format-expression.js";
it("explicit legacy conversion preserves all AND leaf semantics and negation without mutating source", () => {
  const conditions = [
    { type: "title", patterns: ["A", "B"], negate: true },
    { type: "source", sources: ["webdl"] },
  ];
  const converted = legacyExpression(conditions);
  expect(converted.op).toBe("all");
  expect(expressionLeaves(converted)).toEqual(conditions);
  expect(expressionLeaves({ op: "not", node: { op: "any", nodes: [converted] } })).toEqual(
    conditions
  );
  expressionLeaves(converted)[0]!.negate = false;
  expect(conditions[0]!.negate).toBe(true);
});
