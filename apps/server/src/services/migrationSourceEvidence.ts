import { isFreshEvidence } from "./downloadReadiness.js";

/** Full takeover accepts a configuration apply at most this old. */
export const CONFIGURATION_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60_000;
/** Full takeover accepts a file reconciliation at most this old. */
export const FILE_EVIDENCE_MAX_AGE_MS = 15 * 60_000;
/** A file report proves the filesystem only while every one of these counts is zero. */
export const FILE_EVIDENCE_PROBLEM_COUNTS = [
  "unverifiable",
  "missingOnDisk",
  "unmatchedItem",
  "unmatchedEpisode",
  "unmatchedTrack",
  "markedMissing",
  "sizeMismatch",
] as const;

/** Whether a stored apply result recorded zero failures. Malformed JSON throws. */
export function applyResultSucceeded(result: string | null): boolean {
  const parsed = JSON.parse(result ?? "null") as { failed?: unknown[] } | null;
  return !!parsed && Array.isArray(parsed.failed) && parsed.failed.length === 0;
}

/** Whether a stored file report proves the whole source library. Malformed JSON throws. */
export function fileEvidenceComplete(plan: string, sourceApp: string): boolean {
  const report = JSON.parse(plan) as {
    counts?: Record<string, unknown>;
    unmountedRoots?: unknown[];
    sonarrIdentity?: { version?: unknown; retained?: unknown; linked?: unknown; held?: unknown };
  } | null;
  if (!report?.counts) return false;
  const { counts } = report;
  if (
    FILE_EVIDENCE_PROBLEM_COUNTS.some((key) => counts[key] !== 0) ||
    !Array.isArray(report.unmountedRoots) ||
    report.unmountedRoots.length !== 0
  )
    return false;
  if (sourceApp !== "sonarr") return true;

  // Legacy Sonarr reports verified raw coordinates and could miss conflicts in episode identity.
  const proof = report.sonarrIdentity;
  return (
    proof?.version === 1 &&
    proof.held === 0 &&
    typeof proof.retained === "number" &&
    Number.isSafeInteger(proof.retained) &&
    proof.retained >= 0 &&
    proof.linked === 0 &&
    Number.isSafeInteger(counts.donorFiles) &&
    proof.retained === counts.donorFiles &&
    counts.verified === counts.donorFiles
  );
}

/** Library donors whose files Full takeover must reconcile, not only their configuration. */
export function requiresFileReconciliation(sourceApp: string): boolean {
  return /^(radarr|sonarr|lidarr)$/.test(sourceApp);
}

export interface SourceEvidenceRow {
  id: string;
  created_at: string;
  plan: string;
  result: string | null;
}
export type SourceTakeoverBlocker =
  | { code: "config_apply_missing" }
  | { code: "config_apply_failed"; at: string }
  | { code: "config_apply_stale"; at: string }
  | { code: "files_apply_missing" }
  | { code: "files_apply_failed"; at: string }
  | { code: "files_apply_incomplete"; at: string }
  | { code: "files_apply_stale"; at: string }
  | { code: "files_before_config"; at: string }
  | { code: "report_malformed"; at: string };

/**
 * The Full-takeover rules for one donor source, applied to its latest configuration apply and file
 * reconciliation: both must exist (files only for library donors), have succeeded, be fresh, and
 * the files must have run after the configuration. Pure: callers read the rows.
 */
export function sourceTakeoverBlockers(
  sourceApp: string,
  configApply: SourceEvidenceRow | null,
  filesApply: SourceEvidenceRow | null,
  now: number = Date.now()
): SourceTakeoverBlocker[] {
  const blockers: SourceTakeoverBlocker[] = [];
  if (!configApply) blockers.push({ code: "config_apply_missing" });
  else {
    const at = configApply.created_at;
    try {
      if (!applyResultSucceeded(configApply.result)) blockers.push({ code: "config_apply_failed", at });
    } catch {
      blockers.push({ code: "report_malformed", at });
    }
    if (!isFreshEvidence(at, CONFIGURATION_EVIDENCE_MAX_AGE_MS, now))
      blockers.push({ code: "config_apply_stale", at });
  }
  if (!filesApply) {
    if (requiresFileReconciliation(sourceApp)) blockers.push({ code: "files_apply_missing" });
    return blockers;
  }
  const at = filesApply.created_at;
  try {
    if (!applyResultSucceeded(filesApply.result)) blockers.push({ code: "files_apply_failed", at });
    else if (!fileEvidenceComplete(filesApply.plan, sourceApp))
      blockers.push({ code: "files_apply_incomplete", at });
  } catch {
    blockers.push({ code: "report_malformed", at });
  }
  if (!isFreshEvidence(at, FILE_EVIDENCE_MAX_AGE_MS, now))
    blockers.push({ code: "files_apply_stale", at });
  if (configApply && Date.parse(at) < Date.parse(configApply.created_at))
    blockers.push({ code: "files_before_config", at });
  return blockers;
}
