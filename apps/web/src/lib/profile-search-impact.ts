import { qualityProfileImpactRequestSchema, qualityProfileImpactResponseSchema, type QualityProfileImpactDraft, type QualityProfileImpactResponse } from "@mediarr/contracts";
import type { ProfileSemanticValues } from "./profile-semantic-diff.js";
import { t } from "../i18n/messages.js";

export const PROFILE_IMPACT_DEBOUNCE_MS = 500;
const fields = ["allowed", "cutoff", "qualityGroups", "upgradesAllowed", "minFormatScore", "cutoffFormatScore", "formatScores"] as const;
function stable(value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) return `invalid-number:${String(value)}`;
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  return value;
}
export const profileImpactDraftKey = (value: unknown) => JSON.stringify(stable(value));
function semanticField(key: typeof fields[number], value: unknown) {
  if (key === "allowed" && Array.isArray(value)) return [...value].sort();
  if (key === "qualityGroups" && Array.isArray(value)) return value.map(group => Array.isArray(group) ? [...group].sort() : group);
  if (key === "formatScores" && value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, score]) => score !== 0));
  return value;
}
export function searchRelevantDraft(current: ProfileSemanticValues, proposed: ProfileSemanticValues): QualityProfileImpactDraft | null {
  const draft: QualityProfileImpactDraft = {};
  for (const key of fields) if (profileImpactDraftKey(semanticField(key, current[key])) !== profileImpactDraftKey(semanticField(key, proposed[key]))) Object.assign(draft, { [key]: proposed[key] });
  return Object.keys(draft).length ? draft : null;
}
export function profileImpactRequest(profileId: string, expectedUpdatedAt: string, draft: QualityProfileImpactDraft) {
  const parsed = qualityProfileImpactRequestSchema.safeParse({ profileId, expectedUpdatedAt, draft });
  if (!parsed.success) throw new Error(t("profileImpactAuto.invalidDraft"));
  return parsed.data;
}
export function readProfileImpactResponse(value: unknown, request: ReturnType<typeof profileImpactRequest>, current: ProfileSemanticValues) {
  const parsed = qualityProfileImpactResponseSchema.safeParse(value);
  if (!parsed.success || parsed.data.binding.profileId !== request.profileId || parsed.data.binding.updatedAt !== request.expectedUpdatedAt ||
    profileImpactDraftKey(parsed.data.binding.draft) !== profileImpactDraftKey(request.draft)) throw new Error(t("profileImpactAuto.invalidEvidence"));
  const impact = parsed.data.impact;
  for (const key of fields) {
    const before = semanticField(key, impact.before[key]), after = semanticField(key, impact.after[key]);
    if (profileImpactDraftKey(before) !== profileImpactDraftKey(semanticField(key, current[key])) ||
      profileImpactDraftKey(after) !== profileImpactDraftKey(semanticField(key, key in request.draft ? request.draft[key] : impact.before[key]))) throw new Error(t("profileImpactAuto.invalidEvidence"));
  }
  return parsed.data;
}
export function profileImpactCompactSummary(impact: QualityProfileImpactResponse["impact"]["searches"]): string {
  return t("profileImpactAuto.compact", { scanned: impact.scanned, limit: impact.scanLimit, before: impact.upgradeTargetsBefore, after: impact.upgradeTargetsAfter, added: impact.newlyEligible, removed: impact.noLongerEligible,
    unknownBefore: impact.unknownBefore, unknownAfter: impact.unknownAfter, scope: t(impact.complete ? "profileImpactAuto.compactComplete" : "profileImpactAuto.compactPartial") });
}
