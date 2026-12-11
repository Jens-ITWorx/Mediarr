/**
 * ST085: targets × event classes as one grid. A rule with an empty class list covers every class,
 * so the grid is computed from the ENABLED rules only, and a toggle is translated back into the
 * smallest set of rule patches — never into an empty list, which would silently mean "everything".
 */
export interface MatrixRule {
  id: string;
  targetId: string;
  enabled: boolean;
  priority: number;
  eventClasses: string[];
}

export type MatrixCell = "routed" | "off" | "noRule";

const covers = (rule: MatrixRule, classId: string) =>
  rule.eventClasses.length === 0 || rule.eventClasses.includes(classId);

const enabledRulesFor = (rules: readonly MatrixRule[], targetId: string) =>
  rules
    .filter((rule) => rule.targetId === targetId && rule.enabled)
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

export function matrixCell(rules: readonly MatrixRule[], targetId: string, classId: string): MatrixCell {
  const mine = enabledRulesFor(rules, targetId);
  if (mine.length === 0) return "noRule";
  return mine.some((rule) => covers(rule, classId)) ? "routed" : "off";
}

export type MatrixPatch =
  | { ruleId: string; eventClasses: string[] }
  | { ruleId: string; enabled: false };

/** The patches that flip one cell; null when the target has no enabled rule to carry the class. */
export function toggleMatrixCell(
  rules: readonly MatrixRule[],
  targetId: string,
  classId: string,
  allClassIds: readonly string[]
): MatrixPatch[] | null {
  const mine = enabledRulesFor(rules, targetId);
  if (mine.length === 0) return null;
  if (mine.some((rule) => covers(rule, classId))) {
    return mine
      .filter((rule) => covers(rule, classId))
      .map((rule) => {
        const current = rule.eventClasses.length === 0 ? [...allClassIds] : rule.eventClasses;
        const next = current.filter((id) => id !== classId);
        // an empty list would mean "all classes": switch the rule off instead
        return next.length === 0 ? { ruleId: rule.id, enabled: false as const } : { ruleId: rule.id, eventClasses: next };
      });
  }
  const first = mine[0]!;
  const next = [...first.eventClasses, classId];
  const coversAll = allClassIds.length > 0 && allClassIds.every((id) => next.includes(id));
  return [{ ruleId: first.id, eventClasses: coversAll ? [] : next }];
}
