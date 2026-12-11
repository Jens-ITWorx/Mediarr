import type { ReleaseRestrictionDto, ReleaseRestrictionScope } from "@mediarr/contracts";

/**
 * ST038: contradictions the operator should see before a search silently finds nothing.
 * - "requireAndReject": within the SAME scope, one enabled rule requires a phrase another rejects,
 *   so every release that satisfies the first is refused by the second.
 * - "rejectsEverything": an enabled reject rule has a pattern that matches the empty string (for
 *   example `.*`), so it refuses every release in its scope.
 * Only what can be proven from the rules themselves is reported; nothing is guessed from traffic.
 */
export type RestrictionConflict =
  | { kind: "requireAndReject"; phrase: string; requireRule: string; rejectRule: string; scopeKey: string }
  | { kind: "rejectsEverything"; rule: string; pattern: string; scopeKey: string };

export function restrictionScopeKey(scope: ReleaseRestrictionScope | null | undefined): string {
  if (!scope) return "unknown";
  return scope.type === "global" ? "global" : `${scope.type}:${scope.id}`;
}

const phraseKey = (value: string) => value.trim().toLocaleLowerCase();

function matchesEmpty(pattern: string, flags: string): boolean {
  try {
    return new RegExp(pattern, flags).test("");
  } catch {
    return false; // the server validates with RE2; an unparsable pattern is its problem to report
  }
}

export function findRestrictionConflicts(rules: readonly ReleaseRestrictionDto[]): RestrictionConflict[] {
  const active = rules.filter((rule) => rule.enabled && rule.spec);
  const conflicts: RestrictionConflict[] = [];
  for (const rule of active) {
    const spec = rule.spec!;
    if (spec.mode !== "reject") continue;
    for (const alternative of spec.alternatives) {
      if (alternative.type === "regex" && matchesEmpty(alternative.value, alternative.flags)) {
        conflicts.push({ kind: "rejectsEverything", rule: rule.name, pattern: alternative.value, scopeKey: restrictionScopeKey(spec.scope) });
      }
    }
  }
  const seen = new Set<string>();
  for (const require of active.filter((rule) => rule.spec!.mode === "require")) {
    const scopeKey = restrictionScopeKey(require.spec!.scope);
    const required = require.spec!.alternatives.filter((a) => a.type === "phrase").map((a) => phraseKey(a.value));
    // a require rule passes when ANY alternative matches: only a conflict when ALL are rejected
    if (required.length === 0 || required.length !== require.spec!.alternatives.length) continue;
    for (const reject of active.filter((rule) => rule.spec!.mode === "reject" && restrictionScopeKey(rule.spec!.scope) === scopeKey)) {
      const rejected = new Set(reject.spec!.alternatives.filter((a) => a.type === "phrase").map((a) => phraseKey(a.value)));
      if (!required.every((phrase) => rejected.has(phrase))) continue;
      const key = `${require.id}|${reject.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      conflicts.push({ kind: "requireAndReject", phrase: required.join(", "), requireRule: require.name, rejectRule: reject.name, scopeKey });
    }
  }
  return conflicts;
}
