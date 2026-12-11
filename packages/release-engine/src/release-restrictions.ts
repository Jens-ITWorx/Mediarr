import {
  RELEASE_RESTRICTION_LIMIT,
  RELEASE_RESTRICTION_TITLE_LIMIT,
  releaseRestrictionModeSchema,
  releaseRestrictionScopeSchema,
  releaseRestrictionSpecSchema,
  type ReleaseRestrictionEvaluation,
  type ReleaseRestrictionEvidence,
  type ReleaseRestrictionSpec,
} from "@mediarr/contracts";
import { boundedRegexTestResult, isBoundedRegexValid } from "@mediarr/indexers";

/** Current, immutable decision inputs. Invalid stored configuration remains explicit evidence. */
export interface ReleaseRestrictionSnapshot {
  id: string;
  name: string;
  version: number | null;
  configurationDigest: string;
  spec: unknown;
  invalidReason?: string;
}

export function validateReleaseRestrictionSpec(value: unknown): ReleaseRestrictionSpec {
  const parsed = releaseRestrictionSpecSchema.safeParse(value);
  if (!parsed.success) throw new Error(`invalid configuration: ${parsed.error.issues[0]?.message}`);
  for (const alternative of parsed.data.alternatives) {
    if (
      alternative.type === "regex" &&
      !isBoundedRegexValid(alternative.value, alternative.flags)
    ) {
      throw new Error("invalid or unsupported bounded regular expression");
    }
  }
  return parsed.data;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function safeName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120) || "Unnamed restriction";
}

export function evaluateReleaseRestrictions(
  title: string,
  rules: ReleaseRestrictionSnapshot[]
): ReleaseRestrictionEvaluation {
  const result: ReleaseRestrictionEvaluation = { evidence: [], preferenceScore: 0, rejections: [] };
  if (rules.length > RELEASE_RESTRICTION_LIMIT) {
    return evaluateReleaseRestrictions(title, [
      {
        id: "restriction-limit",
        name: "Release restriction limit",
        version: null,
        configurationDigest: `overflow:${rules.length}`,
        spec: null,
        invalidReason:
          "too many applicable rules; configuration must be reduced before acquisition",
      },
    ]);
  }
  for (const rule of rules) {
    const raw = record(rule.spec);
    if (raw.enabled === false) continue;
    const mode = releaseRestrictionModeSchema.safeParse(raw.mode);
    const scope = releaseRestrictionScopeSchema.safeParse(raw.scope);
    const evidence: ReleaseRestrictionEvidence = {
      ruleId: rule.id,
      ruleName: safeName(rule.name),
      version: rule.version,
      configurationDigest: rule.configurationDigest,
      mode: mode.success ? mode.data : null,
      scope: scope.success ? scope.data : null,
      status: "invalid",
      alternatives: [],
      preferenceScore: 0,
    };
    try {
      if (rule.invalidReason) throw new Error(rule.invalidReason);
      if (!Number.isInteger(rule.version) || (rule.version ?? 0) < 1)
        throw new Error("invalid stored revision");
      const spec = validateReleaseRestrictionSpec(rule.spec);
      if (title.length > RELEASE_RESTRICTION_TITLE_LIMIT)
        throw new Error("release title exceeds the evaluation limit");
      evidence.alternatives = spec.alternatives.map((alternative, index) => {
        const matched =
          alternative.type === "phrase"
            ? title.toLowerCase().includes(alternative.value.toLowerCase())
            : boundedRegexTestResult(alternative.value, title, alternative.flags);
        if (matched === null) throw new Error("regular expression evaluation was rejected");
        return { index, type: alternative.type, matched };
      });
      const matched = evidence.alternatives.some((alternative) => alternative.matched);
      evidence.status = matched ? "matched" : "missing";
      if (spec.mode === "reject" && matched) {
        evidence.reason = "rejected text matched";
      } else if (spec.mode === "require" && !matched) {
        evidence.reason = "required text is missing";
      } else if (spec.mode === "prefer" && matched) {
        evidence.preferenceScore = spec.preferenceScore;
        result.preferenceScore += spec.preferenceScore;
      }
    } catch (error) {
      evidence.reason = `invalid: ${error instanceof Error ? error.message : "configuration cannot be evaluated"}`;
      evidence.alternatives = [];
    }
    result.evidence.push(evidence);
    if (evidence.reason)
      result.rejections.push(`Release restriction "${evidence.ruleName}": ${evidence.reason}`);
  }
  return result;
}
