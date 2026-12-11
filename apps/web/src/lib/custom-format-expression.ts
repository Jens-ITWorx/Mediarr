export type ExpressionCondition = Record<string, unknown> & { type: string; negate?: boolean };
export type FormatExpression =
  | { op: "all" | "any"; nodes: FormatExpression[] }
  | { op: "not"; node: FormatExpression }
  | { op: "condition"; condition: ExpressionCondition };
export interface ExpressionTrace {
  op: string;
  status: "matched" | "not-matched" | "unknown-evidence" | "invalid";
  reason?: string;
  children?: ExpressionTrace[];
}
export const blankExpression = (): FormatExpression => ({
  op: "condition",
  condition: { type: "title", patterns: [] },
});
export function expressionLeaves(node: FormatExpression): ExpressionCondition[] {
  return node.op === "condition"
    ? [node.condition]
    : node.op === "not"
      ? expressionLeaves(node.node)
      : node.nodes.flatMap(expressionLeaves);
}
export function legacyExpression(conditions: ExpressionCondition[]): FormatExpression {
  return {
    op: "all",
    nodes: conditions.map((condition) => ({
      op: "condition",
      condition: structuredClone(condition),
    })),
  };
}
