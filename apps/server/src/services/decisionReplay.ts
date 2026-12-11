import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import type { ReleaseGroup } from "@mediarr/indexers";
import {
  DecisionEngine,
  decisionRanking,
  type CandidateEvaluation,
  type DecisionPolicy,
  type DecisionRanking,
  type DecisionTarget,
} from "@mediarr/release-engine";
import { loadPolicyById } from "./policy.js";

type ReplayInput = {
  version: 1;
  target: DecisionTarget;
  groups: ReleaseGroup[];
  matcher: boolean;
  selectedGroupKey: string | null;
};

export type DecisionReplay =
  | {
      status: "unavailable";
      snapshotId: string;
      reason: "legacy_snapshot" | "input_not_retained" | "domain_matcher";
    }
  | {
      status: "replayed";
      snapshotId: string;
      decidedAt: string;
      selection: "automatic" | "manual";
      original: {
        policyVersion: string;
        winnerGroupKey: string | null;
        winnerTitle: string | null;
        /** Whether the stored policy and input reproduce the stored winner. */
        reproducible: boolean;
      };
      proposed: {
        profileId: string | null;
        policyVersion: string;
        winnerGroupKey: string | null;
        winnerTitle: string | null;
        ranking: DecisionRanking;
      };
      winnerChanged: boolean;
      acceptanceChanges: { groupKey: string; title: string; before: boolean; after: boolean }[];
    };

const MAX_CHANGES = 50;

/** SQL classification of replayability without hydrating the large policy/input columns. */
export const decisionReplayability = () =>
  sql<
    "legacy_snapshot" | "input_not_retained" | "domain_matcher" | "available"
  >`case when policy is null then 'legacy_snapshot' when inputs is null then 'input_not_retained' when substr(inputs, 1, 28) = '{"version":1,"matcher":true,' then 'domain_matcher' else 'available' end`;
const rank = (candidates: CandidateEvaluation[]) =>
  [...candidates].sort((a, b) => {
    for (let i = 0; i < Math.max(a.scoreTuple.length, b.scoreTuple.length); i++) {
      const diff = (b.scoreTuple[i] ?? 0) - (a.scoreTuple[i] ?? 0);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
  });
const winnerOf = (candidates: CandidateEvaluation[], selectedGroupKey: string | null) =>
  selectedGroupKey
    ? (candidates.find((c) => c.groupKey === selectedGroupKey && c.accepted) ?? null)
    : (candidates.find((c) => c.accepted) ?? null);
const digest = (policy: DecisionPolicy) =>
  createHash("sha256").update(JSON.stringify({ policy })).digest("hex");

/**
 * Read-only historical simulation: re-scores a stored decision's original release input under a
 * proposed profile (default: the profile the decision used, as it is configured now). Delay/pending
 * evaluation uses the original decision instant. Nothing is grabbed, persisted or changed.
 */
export async function replayDecision(
  db: Db,
  snapshotId: string,
  proposedProfileId?: string
): Promise<DecisionReplay> {
  const row = await db
    .selectFrom("decision_snapshots")
    .select([
      "id",
      "profile_id",
      "policy",
      "policy_version",
      "inputs",
      "ranking",
      "winner_title",
      "decided_at",
    ])
    .where("id", "=", snapshotId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.decision_snapshot_not_found_b2a2a55d4b"), 404);
  if (!row.policy || !row.policy_version)
    return { status: "unavailable", snapshotId, reason: "legacy_snapshot" };
  if (!row.inputs) return { status: "unavailable", snapshotId, reason: "input_not_retained" };
  const input = JSON.parse(row.inputs) as ReplayInput;
  if (input.version !== 1 || !Array.isArray(input.groups))
    throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.decision_snapshot_input_requires_review_596b789354"), 409);
  if (input.matcher) return { status: "unavailable", snapshotId, reason: "domain_matcher" };

  const asOf = Date.parse(row.decided_at);
  const engine = new DecisionEngine(db);
  const originalPolicy = JSON.parse(row.policy) as DecisionPolicy;
  const original = rank(
    engine.evaluate(input.groups, input.target, originalPolicy, undefined, asOf)
  );
  const originalWinner = winnerOf(original, input.selectedGroupKey);

  const profileId = proposedProfileId ?? row.profile_id;
  const { candidates, effectivePolicy } = await engine.evaluateCurrent(
    input.groups,
    input.target,
    await loadPolicyById(db, profileId),
    undefined,
    asOf
  );
  const proposed = rank(candidates);
  // A manual pick is replayed as that same pick: does the proposed policy still accept it?
  const proposedWinner = winnerOf(proposed, input.selectedGroupKey);
  const storedWinner = row.ranking
    ? (JSON.parse(row.ranking) as { winnerGroupKey?: string | null }).winnerGroupKey
    : undefined;
  const before = new Map(original.map((c) => [c.groupKey, c.accepted]));
  return {
    status: "replayed",
    snapshotId,
    decidedAt: row.decided_at,
    selection: input.selectedGroupKey ? "manual" : "automatic",
    original: {
      policyVersion: row.policy_version,
      winnerGroupKey: originalWinner?.groupKey ?? null,
      winnerTitle: originalWinner?.title ?? null,
      // Groups can share a title (protocol/size splits); compare identities when recorded.
      reproducible:
        storedWinner !== undefined
          ? (originalWinner?.groupKey ?? null) === storedWinner
          : (originalWinner?.title ?? null) === row.winner_title,
    },
    proposed: {
      profileId,
      policyVersion: digest(effectivePolicy),
      winnerGroupKey: proposedWinner?.groupKey ?? null,
      winnerTitle: proposedWinner?.title ?? null,
      ranking: decisionRanking(
        proposed,
        proposedWinner,
        input.selectedGroupKey !== null,
        input.target.explanationContext ?? { representationId: null, representationSlotKey: null }
      ),
    },
    winnerChanged: (originalWinner?.groupKey ?? null) !== (proposedWinner?.groupKey ?? null),
    acceptanceChanges: proposed
      .filter((c) => before.has(c.groupKey) && before.get(c.groupKey) !== c.accepted)
      .slice(0, MAX_CHANGES)
      .map((c) => ({
        groupKey: c.groupKey,
        title: c.title,
        before: before.get(c.groupKey)!,
        after: c.accepted,
      })),
  };
}
