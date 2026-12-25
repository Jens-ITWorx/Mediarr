/**
 * Migration engine contracts (M14, MIGRATION_STRATEGY.md). A migration is: read source →
 * versioned snapshot → PLAN (preview/diff/unsupported/conflicts) → APPLY (transactional
 * batches, idempotent) → report with provenance. Never a file operation — configuration and
 * library state only ("never reorganize media merely because configuration was migrated").
 */
import { createHash } from "node:crypto";
import type { ArrProfileAssignment, ArrProfileReference } from "./arr-profile-policy.js";
import type { ArrConnectEntry } from "./connect.js";

export type SourceApp =
  "aonarr" | "radarr" | "sonarr" | "lidarr" | "readarr" | "prowlarr" | "bazarr" | "mylar";

export interface SourceInfo {
  app: SourceApp;
  version: string | null;
  /** URL or file path the snapshot was read from (never includes credentials) */
  location: string;
}

export type PlanItemKind =
  | "movie"
  | "series"
  | "comic-series"
  | "artist"
  | "author"
  | "quality-profile"
  | "custom-format"
  | "indexer"
  | "download-client"
  | "tag"
  | "tag-rule"
  | "list-exclusions"
  | "delay-profile"
  | "release-restriction"
  | "naming"
  | "language-profile"
  | "subtitle-default"
  | "subtitle-assignment"
  | "music-follow";

export type PlanAction = "create" | "merge" | "skip-exists";

export interface PlanItem {
  kind: PlanItemKind;
  name: string;
  action: PlanAction;
  /** human-readable mapping note (e.g. dropped qualities, token substitutions) */
  detail?: string;
  /** how this item was derived: "radarr 5.19: /api/v3/qualityprofile[3]" */
  provenance: string;
  /** apply payload — MAY contain secrets; redactPlan() masks them for any user-facing view */
  payload: unknown;
  /** Exact existing destination matched by the donor's native provider ID. */
  existingIdentityId?: string;
}

export interface PlanNote {
  area: string;
  name: string;
  reason: string;
  /** Verified format bindings retained when the native quality policy still needs review. */
  arrFormatScores?: { sourceProfileId: number; scores: Record<string, number> };
}

export interface MigrationPlan {
  source: SourceInfo;
  /** Explicitly reviewed adaptation; absence retains the legacy plan-hash shape. */
  options?: {
    arrSizePolicy?: "native-reviewed";
    arrProfileAssignments?: ArrProfileAssignment[];
    arrPolicyRepair?: true;
  };
  arrProfileCandidates?: { name: string; source: ArrProfileReference; qualityBasis?: true }[];
  arrDefaultSetupRevision?: string;
  /** Donor Connect entries the switchover checklist compares with Mediarr's integrations. */
  connections?: ArrConnectEntry[];
  /** The Radarr/Sonarr donor's free-space floor for imports, in bytes; offered in Settings to adopt. */
  importMinFreeBytes?: number;
  /** Whether the Radarr/Sonarr donor searched again after a failed download; offered to adopt. */
  redownloadFailed?: boolean;
  /** The Radarr/Sonarr donor's "Propers and Repacks" setting; offered in Settings to adopt. */
  revisionPreference?: "preferAndUpgrade" | "doNotUpgrade" | "doNotPrefer";
  items: PlanItem[];
  /** source settings/entities that cannot be represented — shown, never silently dropped */
  unsupported: PlanNote[];
  /** source data that clashes with existing Mediarr state and needs a human decision */
  conflicts: PlanNote[];
}

export interface ApplyResult {
  created: number;
  merged: number;
  skipped: number;
  failed: { kind: PlanItemKind; name: string; error: string }[];
  /** per-kind reconciliation: planned vs applied */
  counts: Record<string, { planned: number; applied: number }>;
}

const SECRET_KEY_RE = /apikey|api_key|password|secret|token/i;

/** Deep-masks secret-named fields. EVERY user-facing preview/report goes through this
 * (ledger obligation; the donor snapshot reader has its own redactSnapshot for raw DTOs). */
export function redactDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SECRET_KEY_RE.test(k) && typeof v === "string" && v ? "•••" : redactDeep(v),
      ])
    ) as T;
  }
  return value;
}

/** Canonicalize (sort object keys recursively) so serialization is stable regardless of key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonical((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/**
 * Deterministic content hash of a migration plan (R7 — immutable preview/apply). Preview stores this
 * hash; apply rebuilds the plan from the source and may execute it ONLY if the rebuilt plan's hash
 * equals the previewed hash. If the source drifted between preview and apply, the hash differs and
 * apply is refused — apply can never silently execute a plan the operator did not review. The hash is
 * a one-way digest over the full (unredacted) plan, so it captures secret/payload changes too without
 * ever persisting the secrets themselves.
 */
export function planHash(plan: MigrationPlan): string {
  const shape = {
    source: plan.source,
    items: plan.items,
    unsupported: plan.unsupported,
    conflicts: plan.conflicts,
    ...(plan.options ? { options: plan.options } : {}),
    ...(plan.arrProfileCandidates ? { arrProfileCandidates: plan.arrProfileCandidates } : {}),
    ...(plan.arrDefaultSetupRevision ? { arrDefaultSetupRevision: plan.arrDefaultSetupRevision } : {}),
    ...(plan.connections ? { connections: plan.connections } : {}),
    ...(plan.importMinFreeBytes !== undefined ? { importMinFreeBytes: plan.importMinFreeBytes } : {}),
    ...(plan.redownloadFailed !== undefined ? { redownloadFailed: plan.redownloadFailed } : {}),
    ...(plan.revisionPreference ? { revisionPreference: plan.revisionPreference } : {}),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(shape)))
    .digest("hex");
}

export function redactPlan(plan: MigrationPlan): MigrationPlan {
  return { ...plan, items: plan.items.map((i) => ({ ...i, payload: redactDeep(i.payload) })) };
}
