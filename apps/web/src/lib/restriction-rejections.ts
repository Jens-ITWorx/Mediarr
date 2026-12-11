import type { MessageKey } from "../i18n/messages.js";

/** ST036: the releases one restriction rule turned away recently, as the server reports them. */
export type RuleRejectionReason = "rejected_text_matched" | "required_text_missing" | "rule_invalid";

export interface RuleRejection {
  title: string;
  indexers: string[];
  decidedAt: string;
  resourceRef: string | null;
  reason: RuleRejectionReason;
}

export interface RuleRejections {
  windowDays: number;
  scannedSnapshots: number;
  truncated: boolean;
  rejections: RuleRejection[];
}

const REASONS: readonly RuleRejectionReason[] = ["rejected_text_matched", "required_text_missing", "rule_invalid"];

export const RULE_REJECTION_REASON_KEYS: Readonly<Record<RuleRejectionReason, MessageKey>> = {
  rejected_text_matched: "st036.reason.matched",
  required_text_missing: "st036.reason.missing",
  rule_invalid: "st036.reason.invalid",
};

/** Validate the server answer; null when it cannot be read, so the UI says so instead of guessing. */
export function parseRuleRejections(value: unknown): RuleRejections | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.windowDays !== "number" ||
    typeof raw.scannedSnapshots !== "number" ||
    typeof raw.truncated !== "boolean" ||
    !Array.isArray(raw.rejections)
  )
    return null;
  const rejections: RuleRejection[] = [];
  for (const item of raw.rejections) {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (
      typeof row.title !== "string" ||
      typeof row.decidedAt !== "string" ||
      !Array.isArray(row.indexers) ||
      !REASONS.includes(row.reason as RuleRejectionReason) ||
      (row.resourceRef !== null && typeof row.resourceRef !== "string")
    )
      return null;
    rejections.push({
      title: row.title,
      decidedAt: row.decidedAt,
      indexers: row.indexers.filter((name): name is string => typeof name === "string"),
      reason: row.reason as RuleRejectionReason,
      resourceRef: row.resourceRef as string | null,
    });
  }
  return { windowDays: raw.windowDays, scannedSnapshots: raw.scannedSnapshots, truncated: raw.truncated, rejections };
}
