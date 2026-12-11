/**
 * VI007: a release decision as a chain of the ranking rules in the order the engine applies them.
 * Rules before the deciding one were equal for the winner and the runner-up, the deciding rule is
 * where the winner pulled ahead (with both scores), and later rules were never needed. Optional
 * rules (restriction preference, size preference) are only drawn when they decided or could have.
 * Anything the ranking does not prove — a manual pick, a tie, a single accepted release — is said
 * as such; it is never drawn as a decisive rule.
 */
export const DECISION_RULES = [
  "quality",
  "formatScore",
  "restrictionPreference",
  "revision",
  "protocolPreference",
  "sizePreference",
  "seeders",
] as const;
export type DecisionRule = (typeof DECISION_RULES)[number];
const OPTIONAL = new Set<DecisionRule>(["restrictionPreference", "sizePreference"]);

export interface DecisionChainStep {
  rule: DecisionRule;
  state: "equal" | "decisive" | "unused";
}

export interface DecisionChain {
  outcome: "decided" | "manual" | "tied" | "alone" | "none";
  steps: DecisionChainStep[];
  winnerScore: number | null;
  secondScore: number | null;
}

export function decisionChain(
  ranking:
    | {
        selection: "automatic" | "manual" | "none";
        secondChoice: { decidedBy: string | null; winnerScore: number | null; secondScore: number | null } | null;
      }
    | null
    | undefined
): DecisionChain {
  const empty = (outcome: DecisionChain["outcome"]): DecisionChain => ({ outcome, steps: [], winnerScore: null, secondScore: null });
  if (!ranking || ranking.selection === "none") return empty("none");
  const second = ranking.secondChoice;
  if (!second) return empty("alone");
  const decisive = DECISION_RULES.find((rule) => rule === second.decidedBy);
  if (!decisive) return empty(ranking.selection === "manual" ? "manual" : "tied");
  const at = DECISION_RULES.indexOf(decisive);
  const steps = DECISION_RULES.flatMap((rule, index): DecisionChainStep[] => {
    if (index < at) return OPTIONAL.has(rule) ? [] : [{ rule, state: "equal" }];
    if (index === at) return [{ rule, state: "decisive" }];
    return OPTIONAL.has(rule) ? [] : [{ rule, state: "unused" }];
  });
  const score = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return { outcome: "decided", steps, winnerScore: score(second.winnerScore), secondScore: score(second.secondScore) };
}
