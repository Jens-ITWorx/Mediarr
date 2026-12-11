import type { Db } from "@mediarr/database";
import { classifyFailure, strikeLimit, type FailureCategory } from "@mediarr/acquisition";

/**
 * The Download Problems / Recovery projection (§17–§20).
 *
 * One operator question — "what is broken, why, and what should I do about it?" — answered by joining
 * the three records that each hold a piece of it: the exact-release strike ledger, the quarantine
 * store, and the grab that failed. Every row carries its EVIDENCE and a recommended action, because a
 * bare verdict ("failed") is what makes operators distrust automation.
 */

/** The operator-facing problem taxonomy (§18). Deliberately specific — never a generic "failed". */
export type ProblemType =
  | "DETERMINISTIC_FAILURE"
  | "TRANSIENT_FAILURE"
  | "SUSPICIOUS_PAYLOAD"
  | "CORRUPT_ARCHIVE"
  | "INVALID_MEDIA"
  | "IMPORT_FAILURE"
  | "TRACKER_FAILURE"
  | "RECONCILIATION_REQUIRED";

export interface RecoveryAction {
  /** stable id the UI posts back; every one routes through a guarded command */
  id: "re-hunt" | "interactive-search" | "block-release" | "review-quarantine" | "forgive-release";
  label: string;
  /** why this is the sensible next step for THIS problem */
  rationale: string;
  /** true when the action mutates the filesystem or an external client */
  effectful: boolean;
}

export interface DownloadProblem {
  fingerprint: string;
  problemType: ProblemType;
  releaseTitle: string;
  resourceRef: string | null;
  representation: string | null;
  indexerId: string | null;
  clientName: string | null;
  strikes: number;
  /** OP073: the strike count at which this exact release is blocked automatically. */
  strikeLimit: number;
  blocked: boolean;
  latestFailure: string | null;
  category: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  quarantine: {
    id: string;
    quarantinePath: string;
    originalPath: string;
    classification: string;
    reason: string;
    evidence: string[];
  }[];
  rehunt: { attempts: number; nextAttemptAt: string | null; exhausted: boolean } | null;
  /** operator-readable explanation of what happened and what Mediarr did about it */
  explanation: string;
  actions: RecoveryAction[];
}

const TYPE_BY_CATEGORY: Record<FailureCategory, ProblemType> = {
  "unsafe-payload": "SUSPICIOUS_PAYLOAD",
  "corrupt-archive": "CORRUPT_ARCHIVE",
  "invalid-media": "INVALID_MEDIA",
  "reconciliation-required": "RECONCILIATION_REQUIRED",
  "tracker-error": "TRACKER_FAILURE",
  "import-failed": "IMPORT_FAILURE",
  stalled: "TRANSIENT_FAILURE",
  slow: "TRANSIENT_FAILURE",
  unknown: "TRANSIENT_FAILURE",
};

const EXPLANATION: Record<ProblemType, string> = {
  SUSPICIOUS_PAYLOAD:
    "The payload contained a file a media library must never import. It was quarantined with its provenance, and this exact release is blocked.",
  CORRUPT_ARCHIVE:
    "The archive could not be read. Re-downloading the same release would reproduce the same bytes, so this exact release is blocked and a different one should be found.",
  INVALID_MEDIA:
    "The downloaded file is not the media it claimed to be. This exact release is blocked; the release group is not.",
  RECONCILIATION_REQUIRED:
    "Automatic import stopped and kept the payload for review. Nothing was placed in the library.",
  TRACKER_FAILURE:
    "The tracker refused or lost the torrent. This is usually transient — the release is retried until its strike limit.",
  IMPORT_FAILURE: "The download succeeded but the import did not complete.",
  TRANSIENT_FAILURE:
    "The download did not progress. This is usually transient — the release is retried until its strike limit.",
  DETERMINISTIC_FAILURE:
    "This failure would repeat identically on a re-download, so the exact release is blocked.",
};

export class RecoveryViewService {
  constructor(private readonly db: Db) {}

  async problems(limit = 200): Promise<DownloadProblem[]> {
    const strikes = await this.db
      .selectFrom("release_strikes")
      .selectAll()
      .orderBy("last_seen_at", "desc")
      .limit(limit)
      .execute();
    if (strikes.length === 0) return [];

    const quarantine = await this.db
      .selectFrom("quarantine_items")
      .selectAll()
      .where("released_at", "is", null)
      .execute();
    const rehunts = await this.db.selectFrom("recovery_rehunts").selectAll().execute();
    const grabs = await this.db
      .selectFrom("grabs")
      .leftJoin("download_clients", "download_clients.id", "grabs.download_client_id")
      .select([
        "grabs.id as id",
        "grabs.release_title as release_title",
        "grabs.resource_ref as resource_ref",
        "grabs.representation_slot_key as representation",
        "grabs.failure_reason as failure_reason",
        "download_clients.name as client_name",
      ])
      .execute();

    return strikes.map((s) => {
      const evidence = classifyFailure(s.last_reason);
      const deterministic = evidence.deterministic;
      const problemType: ProblemType = deterministic
        ? (TYPE_BY_CATEGORY[evidence.category] ?? "DETERMINISTIC_FAILURE")
        : (TYPE_BY_CATEGORY[evidence.category] ?? "TRANSIENT_FAILURE");

      const grab = grabs.find((g) => g.release_title === s.release_title);
      const rehunt = rehunts.find((r) => r.resource_ref === (s.resource_ref ?? grab?.resource_ref));
      const items = quarantine.filter((q) => q.grab_id === grab?.id);

      return {
        fingerprint: s.fingerprint,
        problemType,
        releaseTitle: s.release_title,
        resourceRef: s.resource_ref ?? grab?.resource_ref ?? null,
        representation: grab?.representation ?? null,
        indexerId: s.indexer_id,
        clientName: grab?.client_name ?? null,
        strikes: Number(s.strikes),
        strikeLimit: strikeLimit(s.last_category ?? evidence.category),
        blocked: Number(s.blocked) === 1,
        latestFailure: s.last_reason,
        category: s.last_category,
        firstSeenAt: s.first_seen_at,
        lastSeenAt: s.last_seen_at,
        quarantine: items.map((q) => {
          let parsed: { reason?: string; evidence?: string[] } = {};
          try {
            parsed = JSON.parse(q.evidence) as { reason?: string; evidence?: string[] };
          } catch {
            parsed = { reason: q.evidence, evidence: [] };
          }
          return {
            id: q.id,
            quarantinePath: q.quarantine_path,
            originalPath: q.original_path,
            classification: q.classification,
            reason: parsed.reason ?? "",
            evidence: parsed.evidence ?? [],
          };
        }),
        rehunt: rehunt
          ? {
              attempts: Number(rehunt.attempts),
              nextAttemptAt: rehunt.next_attempt_at,
              exhausted: rehunt.exhausted_at !== null,
            }
          : null,
        explanation: EXPLANATION[problemType],
        actions: actionsFor(problemType, Number(s.blocked) === 1, items.length > 0),
      };
    });
  }
}

/**
 * The actions offered for a problem. Deliberately conservative and deliberately WITHOUT any
 * "ban this group" control: one bad release says nothing about a group's other work, and offering
 * that button is how a library quietly starves itself.
 */
function actionsFor(type: ProblemType, blocked: boolean, hasQuarantine: boolean): RecoveryAction[] {
  const actions: RecoveryAction[] = [];
  if (hasQuarantine) {
    actions.push({
      id: "review-quarantine",
      label: "Review quarantine",
      rationale: "Inspect the contained payload and its provenance before deciding anything.",
      effectful: false,
    });
  }
  if (blocked) {
    actions.push({
      id: "re-hunt",
      label: "Re-Hunt",
      rationale: "Look for a DIFFERENT release for this item; the failed one stays blocked.",
      effectful: true,
    });
    actions.push({
      id: "forgive-release",
      label: "Un-block this release",
      rationale:
        "Clear the strikes on this exact release so it becomes eligible again — use when the cause was environmental.",
      effectful: false,
    });
  } else {
    actions.push({
      id: "re-hunt",
      label: "Re-Hunt",
      rationale: "Search again for this item now instead of waiting for the next scheduled attempt.",
      effectful: true,
    });
    actions.push({
      id: "block-release",
      label: "Block this exact release",
      rationale: "Stop considering this specific release; the release group is unaffected.",
      effectful: false,
    });
  }
  actions.push({
    id: "interactive-search",
    label: "Interactive search",
    rationale: "Inspect candidates yourself and choose one, with the full Decision Inspector.",
    effectful: false,
  });
  return actions;
}
