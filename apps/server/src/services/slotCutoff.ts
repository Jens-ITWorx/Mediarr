import path from "node:path";
import type { Db } from "@mediarr/database";
import { classifyQuality, parseRelease, qualityRank } from "@mediarr/release-engine";
import { loadPolicyById } from "./policy.js";

/** FS067 — the quality cutoff of a slot's policy and whether the current file meets it. */
export interface SlotCutoff {
  /** The policy's cutoff quality name, e.g. "Bluray-2160p". */
  quality: string;
  met: boolean;
  /** False when the policy does not upgrade at all; `met` is then informational. */
  upgradesAllowed: boolean;
}

/**
 * Read-only evaluation with the same ladder Wanted → Cutoff unmet uses (import-time quality first,
 * a filename parse only for files without one). Unknown quality or an unreadable policy gives null.
 */
export async function slotCutoffEvidence(
  db: Db,
  policyId: string | null,
  importQuality: string | null,
  filePath: string
): Promise<SlotCutoff | null> {
  try {
    const policy = await loadPolicyById(db, policyId);
    const current =
      (importQuality as Parameters<typeof qualityRank>[0] | null) ??
      classifyQuality(parseRelease(path.basename(filePath.replace(/\\/g, "/"))).quality);
    const rank = qualityRank(current, policy.qualityGroups);
    const cutoffRank = qualityRank(policy.cutoff, policy.qualityGroups);
    // an unknown quality says nothing; a known quality outside the allowed groups is below cutoff
    if (current === "Unknown" || cutoffRank < 0) return null;
    return { quality: policy.cutoff, met: rank >= cutoffRank, upgradesAllowed: policy.upgradesAllowed };
  } catch {
    return null;
  }
}
