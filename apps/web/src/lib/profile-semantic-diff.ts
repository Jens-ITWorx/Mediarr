import { formatBytes, formatNumber } from "./format.js";
import { t } from "../i18n/messages.js";
import type { AudiobookQualityPolicy } from "@mediarr/contracts";

export type ProfileSizeLimit =
  | { unit?: "GiB"; minGb?: number; prefGb?: number; maxGb?: number }
  | { unit: "MiB/min"; min?: number; preferred?: number; max?: number };

/** The complete semantic portion of the profile PUT payload. */
export interface ProfileSemanticValues {
  name: string;
  allowed: string[];
  qualityGroups: string[][] | null;
  cutoff: string;
  upgradesAllowed: boolean;
  minFormatScore: number;
  cutoffFormatScore: number | null;
  formatScores: Record<string, number>;
  sizeLimits: Record<string, ProfileSizeLimit>;
  audioPolicy?: AudiobookQualityPolicy | null;
}

function sameSequence(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function canonicalQualityGroups(groups: string[][] | null): string[][] | null {
  return groups?.map((group) => [...group].sort()) ?? null;
}

function sameQualityGroups(left: string[][] | null, right: string[][] | null): boolean {
  const canonicalLeft = canonicalQualityGroups(left);
  const canonicalRight = canonicalQualityGroups(right);
  return canonicalLeft === null
    ? canonicalRight === null
    : canonicalRight !== null &&
        canonicalLeft.length === canonicalRight.length &&
        canonicalLeft.every((group, index) => sameSequence(group, canonicalRight[index]!));
}

function canonicalFormatScores(scores: Record<string, number>): [string, number][] {
  return Object.keys(scores)
    .filter((id) => scores[id] !== 0)
    .sort()
    .map((id): [string, number] => [id, scores[id]!]);
}

function normalizedSizeLimit(limit: ProfileSizeLimit) {
  return limit.unit === "MiB/min"
    ? {
        unit: "MiB/min" as const,
        min: limit.min,
        preferred: limit.preferred,
        max: limit.max,
      }
    : {
        unit: "GiB" as const,
        min: limit.minGb,
        preferred: limit.prefGb,
        max: limit.maxGb,
      };
}

function canonicalSizeLimits(limits: Record<string, ProfileSizeLimit>): [string, unknown][] {
  return Object.keys(limits)
    .sort()
    .map((quality) => [quality, normalizedSizeLimit(limits[quality]!)]);
}

function formatList(items: readonly string[]): string {
  return `[${items.join(", ")}]`;
}

function formatQualityGroups(groups: string[][] | null): string {
  return groups === null
    ? t("residual.legacy_quality_ladder_d8b7e8")
    : formatList(groups.map((group) => [...group].sort().join(" = ")));
}

function formatScore(value: number | undefined): string {
  return String(value ?? 0);
}

function formatSizeLimits(limits: Record<string, ProfileSizeLimit>): string {
  const entries = Object.keys(limits)
    .sort()
    .map((quality) => {
      const limit = normalizedSizeLimit(limits[quality]!);
      return t("residual.value0_value1_min_value2_preferred_value3_max_value4_9d6686", { value0: quality, value1: limit.unit, value2: limit.min ?? "—", value3: limit.preferred ?? "—", value4: limit.max ?? "—" });
    });
  return formatList(entries);
}

/** Returns stable, user-facing descriptions for behaviorally meaningful profile changes. */
export function diffProfileSemantics(
  before: ProfileSemanticValues,
  after: ProfileSemanticValues,
  formatNames: Readonly<Record<string, string>> = {}
): string[] {
  const changes: string[] = [];
  const audioSummary = (policy: AudiobookQualityPolicy | null | undefined) =>
    policy
      ? t("residual.value0_value1_bytes_min_value2_max_value3_998521", { value0: policy.target.tier, value1: policy.target.codec ?? t("residual.any_codec_cbdfa7"), value2: policy.sizeBytes?.min != null ? `${formatBytes(policy.sizeBytes.min)} (${formatNumber(policy.sizeBytes.min)})` : t("residual.any_d6a7cd"), value3: policy.sizeBytes?.max != null ? `${formatBytes(policy.sizeBytes.max)} (${formatNumber(policy.sizeBytes.max)})` : t("residual.any_d6a7cd") })
      : t("policyExperience.none");
  if (audioSummary(before.audioPolicy) !== audioSummary(after.audioPolicy))
    changes.push(
      t("residual.audiobook_audio_policy_value0_value1_796303", { value0: audioSummary(before.audioPolicy), value1: audioSummary(after.audioPolicy) })
    );

  if (before.name !== after.name) changes.push(t("residual.name_value0_value1_9b6174", { value0: before.name, value1: after.name }));
  if (!sameSequence(before.allowed, after.allowed)) {
    changes.push(t("residual.allowed_qualities_value0_value1_991fd6", { value0: formatList(before.allowed), value1: formatList(after.allowed) }));
  }
  if (!sameQualityGroups(before.qualityGroups, after.qualityGroups)) {
    changes.push(
      t("residual.quality_ranking_groups_value0_value1_67247a", { value0: formatQualityGroups(before.qualityGroups), value1: formatQualityGroups(after.qualityGroups) })
    );
  }
  if (before.cutoff !== after.cutoff) {
    changes.push(t("residual.stop_upgrading_at_value0_value1_0d3a7d", { value0: before.cutoff, value1: after.cutoff }));
  }
  if (before.upgradesAllowed !== after.upgradesAllowed) {
    changes.push(
      t("residual.upgrades_value0_value1_799cf1", { value0: before.upgradesAllowed ? t("residual.on_b8d31e") : t("bookDetailPage.off"), value1: after.upgradesAllowed ? t("residual.on_b8d31e") : t("bookDetailPage.off") })
    );
  }
  if (before.minFormatScore !== after.minFormatScore) {
    changes.push(t("residual.minimum_cf_score_value0_value1_c0cd32", { value0: before.minFormatScore, value1: after.minFormatScore }));
  }
  if (before.cutoffFormatScore !== after.cutoffFormatScore) {
    changes.push(
      t("residual.upgrade_cf_score_cutoff_value0_value1_adffbc", { value0: before.cutoffFormatScore ?? t("policyExperience.none"), value1: after.cutoffFormatScore ?? t("policyExperience.none") })
    );
  }

  const beforeScores = canonicalFormatScores(before.formatScores);
  const afterScores = canonicalFormatScores(after.formatScores);
  if (JSON.stringify(beforeScores) !== JSON.stringify(afterScores)) {
    const ids = [
      ...new Set([...Object.keys(before.formatScores), ...Object.keys(after.formatScores)]),
    ]
      .filter((id) => (before.formatScores[id] ?? 0) !== (after.formatScores[id] ?? 0))
      .sort();
    const scoreChanges = ids.map((id) => {
      const label = Object.prototype.hasOwnProperty.call(formatNames, id) ? formatNames[id]! : id;
      return `${label}: ${formatScore(before.formatScores[id])} → ${formatScore(after.formatScores[id])}`;
    });
    changes.push(t("residual.custom_format_scores_value0_1f61c4", { value0: formatList(scoreChanges) }));
  }

  const beforeLimits = canonicalSizeLimits(before.sizeLimits);
  const afterLimits = canonicalSizeLimits(after.sizeLimits);
  if (JSON.stringify(beforeLimits) !== JSON.stringify(afterLimits)) {
    changes.push(
      t("residual.size_limits_value0_value1_e139c8", { value0: formatSizeLimits(before.sizeLimits), value1: formatSizeLimits(after.sizeLimits) })
    );
  }

  return changes;
}
