import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { CandidateSnapshot, CompletenessEvidence, PeerCandidate } from "./types.js";

/**
 * Immutable candidate snapshots + peer reliability history. A snapshot captures the peer state,
 * file listing, completeness, matching evidence, score and decision at ONE moment — it is written
 * once and never updated, so the historical Decision Inspector never changes when the (mutable)
 * peer folder later mutates.
 */
export class CandidateSnapshotStore {
  constructor(private readonly db: Db) {}

  async save(input: {
    searchId: string;
    resourceRef: string;
    candidate: PeerCandidate;
    completeness: CompletenessEvidence | null;
    matchEvidence: Record<string, unknown>;
    peerScore: number;
    decision: "selected" | "rejected" | "pending";
    reason: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto("soulseek_candidate_snapshots")
      .values({
        id,
        search_id: input.searchId,
        resource_ref: input.resourceRef,
        candidate: JSON.stringify(input.candidate),
        completeness: input.completeness ? JSON.stringify(input.completeness) : null,
        match_evidence: JSON.stringify(input.matchEvidence),
        peer_score: input.peerScore,
        decision: input.decision,
        reason: input.reason,
        captured_at: nowIso(),
      })
      .execute();
    return id;
  }

  /** Historical snapshots for a resource (newest first) — the Decision Inspector reads these. */
  async list(resourceRef: string): Promise<CandidateSnapshot[]> {
    const rows = await this.db
      .selectFrom("soulseek_candidate_snapshots")
      .selectAll()
      .where("resource_ref", "=", resourceRef)
      .orderBy("captured_at", "desc")
      .execute();
    return rows.map((r) => ({
      id: r.id,
      searchId: r.search_id,
      resourceRef: r.resource_ref,
      candidate: JSON.parse(r.candidate) as PeerCandidate,
      completeness: r.completeness ? (JSON.parse(r.completeness) as CompletenessEvidence) : null,
      matchEvidence: JSON.parse(r.match_evidence) as Record<string, unknown>,
      peerScore: r.peer_score,
      decision: r.decision as CandidateSnapshot["decision"],
      reason: r.reason,
      capturedAt: r.captured_at,
    }));
  }

  async get(id: string): Promise<CandidateSnapshot | null> {
    const r = await this.db.selectFrom("soulseek_candidate_snapshots").selectAll().where("id", "=", id).executeTakeFirst();
    if (!r) return null;
    return {
      id: r.id,
      searchId: r.search_id,
      resourceRef: r.resource_ref,
      candidate: JSON.parse(r.candidate) as PeerCandidate,
      completeness: r.completeness ? (JSON.parse(r.completeness) as CompletenessEvidence) : null,
      matchEvidence: JSON.parse(r.match_evidence) as Record<string, unknown>,
      peerScore: r.peer_score,
      decision: r.decision as CandidateSnapshot["decision"],
      reason: r.reason,
      capturedAt: r.captured_at,
    };
  }
}

export class PeerHistoryStore {
  constructor(private readonly db: Db) {}

  async get(username: string): Promise<{ successes: number; failures: number } | null> {
    const r = await this.db.selectFrom("soulseek_peer_history").select(["successes", "failures"]).where("username", "=", username).executeTakeFirst();
    return r ? { successes: r.successes, failures: r.failures } : null;
  }

  async all(): Promise<Map<string, { successes: number; failures: number }>> {
    const rows = await this.db.selectFrom("soulseek_peer_history").select(["username", "successes", "failures"]).execute();
    return new Map(rows.map((r) => [r.username, { successes: r.successes, failures: r.failures }]));
  }

  async record(username: string, result: "success" | "failure" | "offline"): Promise<void> {
    const now = nowIso();
    const existing = await this.db.selectFrom("soulseek_peer_history").selectAll().where("username", "=", username).executeTakeFirst();
    if (existing) {
      await this.db
        .updateTable("soulseek_peer_history")
        .set({
          successes: existing.successes + (result === "success" ? 1 : 0),
          failures: existing.failures + (result === "failure" || result === "offline" ? 1 : 0),
          last_result: result,
          updated_at: now,
        })
        .where("username", "=", username)
        .execute();
    } else {
      await this.db
        .insertInto("soulseek_peer_history")
        .values({
          username,
          successes: result === "success" ? 1 : 0,
          failures: result === "failure" || result === "offline" ? 1 : 0,
          last_result: result,
          updated_at: now,
        })
        .execute();
    }
  }
}
