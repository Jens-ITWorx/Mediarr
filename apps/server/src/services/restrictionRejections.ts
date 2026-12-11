import type { Db } from "@mediarr/database";
import { hideAdultRef, hidePrivateCorrelation } from "./adultScope.js";

/**
 * ST036: which releases one release-restriction rule turned away recently, read from the persisted
 * decision snapshots (their candidates carry the per-rule restriction evidence). Read only; the
 * window and the snapshot scan are bounded, and a truncated scan says so instead of guessing.
 */
export const REJECTION_WINDOW_DAYS = 30;
export const REJECTION_SNAPSHOT_SCAN = 300;
export const REJECTION_RESULT_LIMIT = 50;

export type RuleRejectionReason = "rejected_text_matched" | "required_text_missing" | "rule_invalid";

export interface RuleRejection {
  title: string;
  indexers: string[];
  decidedAt: string;
  resourceRef: string | null;
  reason: RuleRejectionReason;
}

export interface RuleRejectionsResponse {
  ruleId: string;
  windowDays: number;
  scannedSnapshots: number;
  /** more snapshots in the window mention the rule than were scanned */
  truncated: boolean;
  rejections: RuleRejection[];
}

interface SnapshotRow {
  resource_ref: string | null;
  decided_at: string;
  candidates: string;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** Why this rule turned the candidate away, or null when it did not. */
export function ruleRejectionReason(evidence: unknown, ruleId: string): RuleRejectionReason | null {
  const item = record(evidence);
  if (!item || item.ruleId !== ruleId) return null;
  if (item.status === "invalid") return "rule_invalid";
  if (item.mode === "reject" && item.status === "matched") return "rejected_text_matched";
  if (item.mode === "require" && item.status === "missing") return "required_text_missing";
  return null;
}

/** Pure projection of snapshot rows (newest first) into this rule's rejections. */
export function projectRuleRejections(
  rows: readonly SnapshotRow[],
  ruleId: string,
  limit = REJECTION_RESULT_LIMIT
): RuleRejection[] {
  const out: RuleRejection[] = [];
  for (const row of rows) {
    let candidates: unknown;
    try {
      candidates = JSON.parse(row.candidates);
    } catch {
      continue;
    }
    if (!Array.isArray(candidates)) continue;
    for (const raw of candidates) {
      const candidate = record(raw);
      if (!candidate || candidate.accepted === true || typeof candidate.title !== "string") continue;
      const evidence = Array.isArray(candidate.restrictionEvidence) ? candidate.restrictionEvidence : [];
      const reason = evidence.map((item) => ruleRejectionReason(item, ruleId)).find((value) => value !== null);
      if (!reason) continue;
      out.push({
        title: candidate.title.slice(0, 500),
        indexers: Array.isArray(candidate.indexers)
          ? candidate.indexers.filter((name): name is string => typeof name === "string").slice(0, 10)
          : [],
        decidedAt: row.decided_at,
        resourceRef: row.resource_ref,
        reason,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export async function readRuleRejections(
  db: Db,
  ruleId: string,
  options: { hidePrivate: boolean; now?: Date }
): Promise<RuleRejectionsResponse> {
  const since = new Date((options.now ?? new Date()).getTime() - REJECTION_WINDOW_DAYS * 86_400_000).toISOString();
  // The rule id is a validated UUID (hex and hyphens), so it is safe inside a LIKE pattern.
  let query = db
    .selectFrom("decision_snapshots")
    .select(["resource_ref", "decided_at", "candidates"])
    .where("decided_at", ">=", since)
    .where("candidates", "like", `%"ruleId":"${ruleId}"%`);
  if (options.hidePrivate)
    query = query
      .where(hideAdultRef("decision_snapshots.resource_ref"))
      .where(hidePrivateCorrelation("decision_snapshots.correlation_id"));
  const rows = await query.orderBy("decided_at", "desc").limit(REJECTION_SNAPSHOT_SCAN + 1).execute();
  const scanned = rows.slice(0, REJECTION_SNAPSHOT_SCAN);
  return {
    ruleId,
    windowDays: REJECTION_WINDOW_DAYS,
    scannedSnapshots: scanned.length,
    truncated: rows.length > REJECTION_SNAPSHOT_SCAN,
    rejections: projectRuleRejections(scanned, ruleId),
  };
}
