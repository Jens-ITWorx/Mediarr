import type { OwnerRef } from "./ownership.js";

const SHA256_RE = /^[a-f0-9]{64}$/i;
const DEFAULT_DURATION_TOLERANCE_SECONDS = 1;
const DEFAULT_MAX_CANDIDATES = 5_000;
const DEFAULT_MAX_CLUSTER_SIZE = 100;

export interface DuplicateSourceSnapshot {
  deviceId: string;
  inode: string;
  sizeBytes: number;
  mtimeMs: number;
  quickHash: string;
}

export interface DuplicateFingerprint {
  status: "available" | "not_applicable" | "unavailable";
  algorithm: "pcm-s16le-mono-16000-sha256";
  value: string | null;
}

export interface DuplicateCandidate {
  assetId: string;
  path: string;
  integrityStatus: "healthy" | "corrupt" | "unavailable";
  fingerprint: DuplicateFingerprint;
  durationSeconds: number | null;
  audioCodec: string | null;
  physicalFileId: string;
  owners: OwnerRef[];
  source: DuplicateSourceSnapshot;
  /**
   * Declared library variants as sorted `entity|variant` pairs, for example
   * `movie:<id>|slot:2160p` or `track:<id>|rendition:<id>`. Absent means not declared.
   */
  variants?: string[];
}

/**
 * True when two files are declared as different variants of the same title: they share an entity
 * but none of that entity's variant keys. Such files are intentional (HD and UHD slots, editions,
 * renditions) and must never be consolidated, whatever their audio or byte evidence says.
 */
export function isDistinctDeclaredVariant(a: DuplicateCandidate, b: DuplicateCandidate): boolean {
  return disjointVariants(byEntity(a), byEntity(b));
}

function byEntity(candidate: DuplicateCandidate) {
  const map = new Map<string, Set<string>>();
  for (const declaration of candidate.variants ?? []) {
    const separator = declaration.indexOf("|");
    if (separator <= 0) continue;
    const entity = declaration.slice(0, separator);
    const keys = map.get(entity) ?? new Set<string>();
    keys.add(declaration.slice(separator + 1));
    map.set(entity, keys);
  }
  return map;
}

function disjointVariants(left: Map<string, Set<string>>, right: Map<string, Set<string>>) {
  for (const [entity, keys] of left) {
    const other = right.get(entity);
    if (other && ![...keys].some((key) => other.has(key))) return true;
  }
  return false;
}

function containsVariantPair(members: DuplicateCandidate[]) {
  // Parse each declaration once. Candidates without declarations cannot form a pair.
  const seen: Map<string, Set<string>>[] = [];
  for (const member of members) {
    if (!member.variants?.length) continue;
    const current = byEntity(member);
    if (!current.size) continue;
    for (const prior of seen) if (disjointVariants(prior, current)) return true;
    seen.push(current);
  }
  return false;
}

export type DuplicateExclusionReason =
  | "input_limit"
  | "integrity_not_healthy"
  | "fingerprint_unavailable"
  | "duration_unavailable"
  | "codec_unavailable"
  | "no_corroborating_peer"
  | "same_physical_file";

export interface DuplicateExclusion {
  assetId: string;
  reason: DuplicateExclusionReason;
}

export interface DuplicateCluster {
  id: string;
  candidates: DuplicateCandidate[];
  evidence: {
    fingerprintAlgorithm: DuplicateFingerprint["algorithm"];
    fingerprint: string;
    audioCodec: string;
    minDurationSeconds: number;
    maxDurationSeconds: number;
    durationSpreadSeconds: number;
    distinctPhysicalFiles: number;
    ownerKinds: string[];
  };
  explanation: string[];
  truncated: boolean;
}

export interface DuplicateClusterResult {
  clusters: DuplicateCluster[];
  excluded: DuplicateExclusion[];
  truncatedInput: boolean;
}

export interface DuplicateRepairAction {
  assetId: string;
  path: string;
  physicalFileId: string;
  kind: "retain" | "review-for-recycle" | "preserve-hardlink-alias" | "preserve-variant";
  reason: string;
  expected: DuplicateCandidate;
}

export interface DuplicateRepairPlan {
  version: 1;
  id: string;
  mode: "dry-run";
  clusterId: string;
  canonicalAssetId: string;
  createdAt: string;
  review: null | {
    status: "approved";
    reviewer: string;
    reviewedAt: string;
  };
  actions: DuplicateRepairAction[];
  explanation: string[];
}

export interface DuplicateRepairMismatch {
  assetId: string;
  fields: string[];
}

export interface DuplicateRepairRevalidation {
  status: "review-required" | "stale" | "ready-for-journal";
  readyForJournal: boolean;
  checkedAt: string;
  mismatches: DuplicateRepairMismatch[];
  explanation: string[];
}

export type DuplicateEvidenceLoader = (
  assetId: string,
  path: string
) => Promise<DuplicateCandidate | null>;

export function buildDuplicateClusters(
  input: DuplicateCandidate[],
  options: {
    durationToleranceSeconds?: number;
    maxCandidates?: number;
    maxClusterSize?: number;
  } = {}
): DuplicateClusterResult {
  const durationTolerance = options.durationToleranceSeconds ?? DEFAULT_DURATION_TOLERANCE_SECONDS;
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const maxClusterSize = options.maxClusterSize ?? DEFAULT_MAX_CLUSTER_SIZE;
  if (durationTolerance < 0 || maxCandidates < 1 || maxClusterSize < 2) {
    throw new Error("Invalid duplicate clustering bounds");
  }

  const sorted = [...input].sort((a, b) => a.assetId.localeCompare(b.assetId));
  const accepted = sorted.slice(0, maxCandidates);
  const excluded: DuplicateExclusion[] = sorted
    .slice(maxCandidates)
    .map((candidate) => ({ assetId: candidate.assetId, reason: "input_limit" }));

  const groups = new Map<string, DuplicateCandidate[]>();
  for (const candidate of accepted) {
    const reason = candidateExclusion(candidate);
    if (reason) {
      excluded.push({ assetId: candidate.assetId, reason });
      continue;
    }
    const codec = candidate.audioCodec!.trim().toLowerCase();
    const fingerprint = candidate.fingerprint.value!.toLowerCase();
    const key = candidate.fingerprint.algorithm + ":" + fingerprint + ":" + codec;
    const bucket = groups.get(key) ?? [];
    bucket.push(candidate);
    groups.set(key, bucket);
  }

  const clusters: DuplicateCluster[] = [];
  for (const [key, candidates] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const byDuration = candidates.sort(
      (a, b) => a.durationSeconds! - b.durationSeconds! || a.assetId.localeCompare(b.assetId)
    );
    let cursor = 0;
    while (cursor < byDuration.length) {
      const firstDuration = byDuration[cursor]!.durationSeconds!;
      let end = cursor + 1;
      while (
        end < byDuration.length &&
        byDuration[end]!.durationSeconds! - firstDuration <= durationTolerance
      ) {
        end += 1;
      }
      const start = cursor;
      cursor = end;
      if (end === start + 1) {
        excluded.push({ assetId: byDuration[start]!.assetId, reason: "no_corroborating_peer" });
        continue;
      }
      const physical = byDuration[start]!.physicalFileId;
      let other = start + 1;
      while (other < end && byDuration[other]!.physicalFileId === physical) other++;
      if (other === end) {
        for (let i = start; i < end; i++)
          excluded.push({ assetId: byDuration[i]!.assetId, reason: "same_physical_file" });
        continue;
      }

      const members = byDuration.slice(start, Math.min(end, start + Math.trunc(maxClusterSize)));
      const fingerprint = members[0]!.fingerprint.value!.toLowerCase();
      const audioCodec = members[0]!.audioCodec!.trim().toLowerCase();
      const ownerKinds = [
        ...new Set(
          members.flatMap((candidate) => candidate.owners.map((owner) => owner.ownerKind))
        ),
      ].sort();
      const minDurationSeconds = members[0]!.durationSeconds!;
      const maxDurationSeconds = members[members.length - 1]!.durationSeconds!;
      const clusterKey = key + ":" + Math.round(minDurationSeconds * 1000);
      clusters.push({
        id: "exact-audio:" + stableToken(clusterKey),
        candidates: members,
        evidence: {
          fingerprintAlgorithm: members[0]!.fingerprint.algorithm,
          fingerprint,
          audioCodec,
          minDurationSeconds,
          maxDurationSeconds,
          durationSpreadSeconds: maxDurationSeconds - minDurationSeconds,
          distinctPhysicalFiles: new Set(members.map((candidate) => candidate.physicalFileId)).size,
          ownerKinds,
        },
        explanation: [
          "Exact decoded-audio SHA-256 matches for every candidate.",
          "Audio codec matches and duration spread is within " + durationTolerance + " second(s).",
          "Ownership and physical file identity remain visible; hardlinks are never counted as removable duplicate bytes.",
          "Fingerprint evidence is corroborative only: every repair remains dry-run, reviewed and revalidated.",
          ...(containsVariantPair(members)
            ? [
                "Some members are declared as different variants of the same title (for example HD and UHD); those are kept as intentional variants.",
              ]
            : []),
        ],
        truncated: end - start > maxClusterSize,
      });
    }
  }

  return {
    clusters,
    excluded: excluded.sort(
      (a, b) => a.assetId.localeCompare(b.assetId) || a.reason.localeCompare(b.reason)
    ),
    truncatedInput: sorted.length > maxCandidates,
  };
}

export function createDuplicateRepairPlan(
  cluster: DuplicateCluster,
  canonicalAssetId: string,
  now: () => Date = () => new Date()
): DuplicateRepairPlan {
  if (cluster.truncated) throw new Error("Cannot plan repair from a truncated duplicate cluster");
  const canonical = cluster.candidates.find((candidate) => candidate.assetId === canonicalAssetId);
  if (!canonical) throw new Error("Canonical asset is not part of the duplicate cluster");

  const primaryByPhysicalId = new Map<string, string>();
  for (const candidate of cluster.candidates) {
    if (!primaryByPhysicalId.has(candidate.physicalFileId)) {
      primaryByPhysicalId.set(candidate.physicalFileId, candidate.assetId);
    }
  }

  const actions = cluster.candidates.map((candidate): DuplicateRepairAction => {
    let kind: DuplicateRepairAction["kind"];
    let reason: string;
    if (candidate.assetId === canonicalAssetId) {
      kind = "retain";
      reason = "Operator-selected canonical asset; always retained.";
    } else if (
      candidate.physicalFileId === canonical.physicalFileId ||
      primaryByPhysicalId.get(candidate.physicalFileId) !== candidate.assetId
    ) {
      kind = "preserve-hardlink-alias";
      reason =
        "Shares a physical file identity with another entry; removing bytes would affect another owner.";
    } else if (isDistinctDeclaredVariant(candidate, canonical)) {
      kind = "preserve-variant";
      reason =
        "Declared as a different variant (slot, edition or rendition) of the same title; intentional, never consolidated.";
    } else {
      kind = "review-for-recycle";
      reason =
        "Distinct physical bytes with corroborated duplicate evidence; review and journal gates are still required.";
    }
    return {
      assetId: candidate.assetId,
      path: candidate.path,
      physicalFileId: candidate.physicalFileId,
      kind,
      reason,
      expected: cloneCandidate(candidate),
    };
  });

  return {
    version: 1,
    id: "duplicate-repair:" + stableToken(cluster.id + ":" + canonicalAssetId),
    mode: "dry-run",
    clusterId: cluster.id,
    canonicalAssetId,
    createdAt: now().toISOString(),
    review: null,
    actions,
    explanation: [
      "This plan is descriptive and performs no filesystem action.",
      "An explicit operator review is required before journal handoff.",
      "Every candidate is reloaded and compared with the reviewed identity, content, fingerprint, duration, codec and ownership evidence.",
      "Even a ready plan must execute through the existing journal/recycle safety path; fingerprint evidence never authorizes deletion.",
    ],
  };
}

export function approveDuplicateRepairPlan(
  plan: DuplicateRepairPlan,
  review: { reviewer: string; reviewedAt?: string }
): DuplicateRepairPlan {
  const reviewer = review.reviewer.trim();
  if (!reviewer) throw new Error("Reviewer is required");
  return {
    ...plan,
    review: {
      status: "approved",
      reviewer,
      reviewedAt: review.reviewedAt ?? new Date().toISOString(),
    },
  };
}

export async function revalidateDuplicateRepairPlan(
  plan: DuplicateRepairPlan,
  loadCurrent: DuplicateEvidenceLoader,
  now: () => Date = () => new Date()
): Promise<DuplicateRepairRevalidation> {
  const mismatches: DuplicateRepairMismatch[] = [];
  for (const action of plan.actions) {
    const current = await loadCurrent(action.assetId, action.path);
    const fields = current ? changedFields(action.expected, current) : ["source_missing"];
    if (fields.length > 0) mismatches.push({ assetId: action.assetId, fields });
  }

  if (mismatches.length > 0) {
    return {
      status: "stale",
      readyForJournal: false,
      checkedAt: now().toISOString(),
      mismatches,
      explanation: [
        "Source or evidence drift detected; the reviewed plan is invalid and fails closed.",
      ],
    };
  }
  if (plan.review?.status !== "approved") {
    return {
      status: "review-required",
      readyForJournal: false,
      checkedAt: now().toISOString(),
      mismatches: [],
      explanation: ["All evidence is current, but explicit operator review is still required."],
    };
  }
  return {
    status: "ready-for-journal",
    readyForJournal: true,
    checkedAt: now().toISOString(),
    mismatches: [],
    explanation: [
      "Every source and evidence snapshot still matches the reviewed plan.",
      "Ready only for journal handoff; this result never deletes or mutates media.",
    ],
  };
}

function candidateExclusion(candidate: DuplicateCandidate): DuplicateExclusionReason | null {
  if (candidate.integrityStatus !== "healthy") return "integrity_not_healthy";
  if (
    candidate.fingerprint.status !== "available" ||
    candidate.fingerprint.value == null ||
    !SHA256_RE.test(candidate.fingerprint.value)
  )
    return "fingerprint_unavailable";
  if (candidate.durationSeconds == null || !Number.isFinite(candidate.durationSeconds))
    return "duration_unavailable";
  if (!candidate.audioCodec?.trim()) return "codec_unavailable";
  return null;
}

function changedFields(expected: DuplicateCandidate, current: DuplicateCandidate): string[] {
  const fields: string[] = [];
  if (expected.assetId !== current.assetId) fields.push("asset_id");
  if (expected.path !== current.path) fields.push("path");
  if (expected.integrityStatus !== current.integrityStatus) fields.push("integrity_status");
  if (
    expected.fingerprint.status !== current.fingerprint.status ||
    expected.fingerprint.algorithm !== current.fingerprint.algorithm ||
    expected.fingerprint.value?.toLowerCase() !== current.fingerprint.value?.toLowerCase()
  )
    fields.push("fingerprint");
  if (expected.durationSeconds !== current.durationSeconds) fields.push("duration");
  if (expected.audioCodec?.toLowerCase() !== current.audioCodec?.toLowerCase())
    fields.push("codec");
  if (expected.physicalFileId !== current.physicalFileId) fields.push("physical_file");
  if (ownerKey(expected.owners) !== ownerKey(current.owners)) fields.push("ownership");
  if (expected.source.deviceId !== current.source.deviceId) fields.push("source_device");
  if (expected.source.inode !== current.source.inode) fields.push("source_inode");
  if (expected.source.sizeBytes !== current.source.sizeBytes) fields.push("source_size");
  if (expected.source.mtimeMs !== current.source.mtimeMs) fields.push("source_mtime");
  if (expected.source.quickHash !== current.source.quickHash) fields.push("source_quick_hash");
  return fields;
}

function ownerKey(owners: OwnerRef[]): string {
  return owners
    .map((owner) => owner.ownerKind + ":" + owner.ownerRef)
    .sort()
    .join("|");
}

function cloneCandidate(candidate: DuplicateCandidate): DuplicateCandidate {
  return {
    ...candidate,
    fingerprint: { ...candidate.fingerprint },
    owners: candidate.owners.map((owner) => ({ ...owner })),
    source: { ...candidate.source },
    ...(candidate.variants ? { variants: [...candidate.variants] } : {}),
  };
}

function stableToken(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
