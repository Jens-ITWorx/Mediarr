import type { DecisionPolicy } from "./decision.js";
import { QUALITIES, qualityRank, type QualityName } from "./qualities.js";

/** Never offered as a "watchable for now" fallback: these are recordings, not releases. */
const NEVER_RELAXABLE: readonly QualityName[] = ["CAM", "TELESYNC"];

type RelaxationPolicy = Pick<DecisionPolicy, "allowedQualities" | "cutoff" | "qualityGroups">;

/**
 * OP082 — the qualities an operator may accept ONCE in addition to a profile: ranked strictly below
 * the profile's cutoff (so the item stays below cutoff and a later upgrade remains possible), not
 * already allowed, and never CAM/TELESYNC. Ordered best first.
 */
export function relaxableQualities(policy: RelaxationPolicy): QualityName[] {
  const groups = policy.qualityGroups ?? null;
  const cutoffRank = qualityRank(policy.cutoff, groups);
  if (cutoffRank < 0) return [];
  return QUALITIES.filter(
    (quality) =>
      !NEVER_RELAXABLE.includes(quality) &&
      !policy.allowedQualities.includes(quality) &&
      qualityRank(quality, groups) >= 0 &&
      qualityRank(quality, groups) < cutoffRank
  ).reverse();
}

/**
 * The policy for one relaxed search: identical to the profile except that exactly one extra quality
 * is allowed. Cutoff, upgrade rules, scores and size limits are untouched. An extra quality that is
 * not relaxable for this policy leaves the policy unchanged (fail closed: no silent widening).
 */
export function relaxPolicyForQuality<T extends RelaxationPolicy>(policy: T, extra: string): T {
  if (!relaxableQualities(policy).includes(extra as QualityName)) return policy;
  return { ...policy, allowedQualities: [...policy.allowedQualities, extra as QualityName] };
}
