import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Db } from "@mediarr/database";
import {
  existingAncestor,
  freeBytes,
  lstatSourceIdentity,
  sourceContentSnapshot,
  statIdentity,
  type SourceObjectIdentity,
} from "@mediarr/storage";
import type { ImportStrategy, WorkbenchMapping } from "./planner.js";
import {
  captureTargetContainment,
  verifyTargetContainment,
  type TargetContainmentEvidence,
} from "./roots.js";

/**
 * Durable, immutable Workbench plans (M30).
 *
 * The operator reviews a SPECIFIC set of effects. A client that hands back a mapping list plus a hash
 * of that same list proves nothing — it can approve itself. So the reviewed plan is persisted
 * server-side together with the evidence it was judged against, and execution addresses it by id
 * alone. Immediately before execution the recorded evidence is re-verified against the live system;
 * any divergence is a typed conflict and the plan goes PLAN_STALE rather than executing a different
 * set of effects than the one that was approved.
 */

export type ConflictCode =
  | "TARGET_EXISTS"
  | "SOURCE_CHANGED"
  | "SOURCE_MISSING"
  | "OWNERSHIP_CONFLICT"
  | "REPRESENTATION_CONFLICT"
  | "IDENTITY_AMBIGUOUS"
  | "INSUFFICIENT_SPACE"
  | "CROSS_FILESYSTEM"
  | "UNSAFE_ARCHIVE"
  | "UNPACK_RECONCILIATION_REQUIRED"
  | "PLAN_STALE";

export interface PlanConflict {
  code: ConflictCode;
  itemId: string | null;
  sourcePath: string | null;
  message: string;
  /** what the operator can do about it */
  remediation: string;
}

export interface PlanItemInput extends WorkbenchMapping {
  targetRoot: string;
  ownershipExpectation: string;
  identityRevision?: string | null;
  representationTarget?: string | null;
  /** for a multi-episode file: every episode identity this one file satisfies */
  episodeTargets?: string[];
  ops: string[];
  warnings: string[];
  storageDeltaBytes: number;
}

export interface PlanContext {
  origin: string;
  originRef?: string | null;
  createdBy?: string | null;
  safeMode: boolean;
}

export interface StoredPlanItem {
  id: string;
  position: number;
  sourcePath: string;
  sourceDeviceId: string;
  sourceInode: string;
  sourceType: string;
  sourceSizeBytes: number;
  /** Full-file SHA-256 captured when the operator reviewed this exact source object. */
  sourceContentSha256: string | null;
  targetPath: string;
  targetDeviceId: string | null;
  targetRoot: string;
  targetRootRealPath: string | null;
  targetRootDeviceId: string | null;
  targetRootInode: string | null;
  targetRelativePath: string | null;
  domain: string;
  strategy: ImportStrategy;
  preserveSource: boolean;
  ownershipExpectation: string;
  identityRevision: string | null;
  representationTarget: string | null;
  episodeTargets: string[];
  storageDeltaBytes: number;
  ops: string[];
  warnings: string[];
  status: string;
  resultReason: string | null;
}

export interface StoredPlan {
  id: string;
  planHash: string;
  status: string;
  origin: string;
  originRef: string | null;
  operationCount: number;
  totalStorageDeltaBytes: number;
  safeModeAtReview: boolean;
  conflicts: PlanConflict[];
  createdAt: string;
  updatedAt: string;
  executedAt: string | null;
  jobId: string | null;
  items: StoredPlanItem[];
}

/**
 * Hash over the EXECUTION-DETERMINING fields only. Two plans with the same hash produce the same
 * effects; presentation-only fields (warnings, timestamps) are excluded so the hash is stable.
 */
export function hashPlanItems(
  items: (Pick<
    StoredPlanItem,
    | "sourcePath"
    | "sourceDeviceId"
    | "sourceInode"
    | "sourceType"
    | "sourceSizeBytes"
    | "sourceContentSha256"
    | "targetPath"
    | "targetDeviceId"
    | "targetRoot"
    | "domain"
    | "strategy"
    | "preserveSource"
    | "ownershipExpectation"
    | "identityRevision"
    | "representationTarget"
    | "episodeTargets"
    | "storageDeltaBytes"
  > &
    Partial<
      Pick<
        StoredPlanItem,
        "targetRootRealPath" | "targetRootDeviceId" | "targetRootInode" | "targetRelativePath"
      >
    >)[]
): string {
  const shape = {
    version: 3,
    items: items.map((i) => ({
      sourcePath: i.sourcePath,
      sourceDeviceId: i.sourceDeviceId,
      sourceInode: i.sourceInode,
      sourceType: i.sourceType,
      sourceSizeBytes: i.sourceSizeBytes,
      sourceContentSha256: i.sourceContentSha256,
      targetPath: i.targetPath,
      targetDeviceId: i.targetDeviceId,
      targetRoot: i.targetRoot,
      targetRootRealPath: i.targetRootRealPath ?? null,
      targetRootDeviceId: i.targetRootDeviceId ?? null,
      targetRootInode: i.targetRootInode ?? null,
      targetRelativePath: i.targetRelativePath ?? null,
      domain: i.domain,
      strategy: i.strategy,
      preserveSource: i.preserveSource,
      ownershipExpectation: i.ownershipExpectation,
      identityRevision: i.identityRevision ?? null,
      representationTarget: i.representationTarget ?? null,
      episodeTargets: i.episodeTargets,
      storageDeltaBytes: i.storageDeltaBytes,
    })),
  };
  return createHash("sha256").update(JSON.stringify(shape)).digest("hex");
}

function sameSourceObject(a: SourceObjectIdentity, b: SourceObjectIdentity): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.inode === b.inode &&
    a.type === b.type &&
    a.sizeBytes === b.sizeBytes
  );
}

async function deviceOfTargetPath(targetPath: string): Promise<string | null> {
  try {
    const anchor = await existingAncestor(targetPath);
    return (await statIdentity(anchor)).deviceId;
  } catch {
    return null;
  }
}

export class WorkbenchPlanStore {
  constructor(private readonly db: Db) {}

  /**
   * Capture a reviewed plan. Source identity is read with `lstat` (never following a link) and the
   * exact opened regular file is fully hashed. The persisted (dev, ino, type, size, sha256) binds the
   * approved effects to both the path object and all of its reviewed bytes.
   */
  async create(
    items: PlanItemInput[],
    ctx: PlanContext,
    admit?: (trx: Db) => Promise<void>
  ): Promise<StoredPlan> {
    const now = new Date().toISOString();
    const planId = randomUUID();
    const stored: StoredPlanItem[] = [];

    for (const [position, input] of items.entries()) {
      const snapshot = await sourceContentSnapshot(input.filePath).catch(() => null);
      if (!snapshot) {
        throw new Error(`source is not readable: ${input.filePath}`);
      }
      const targetEvidence = await captureTargetContainment(input.targetRoot, input.targetPath);
      stored.push({
        id: randomUUID(),
        position,
        sourcePath: input.filePath,
        sourceDeviceId: snapshot.identity.deviceId,
        sourceInode: snapshot.identity.inode,
        sourceType: snapshot.identity.type,
        sourceSizeBytes: snapshot.identity.sizeBytes,
        sourceContentSha256: snapshot.sha256,
        targetPath: input.targetPath,
        targetDeviceId: await deviceOfTargetPath(input.targetPath),
        targetRoot: targetEvidence.rootPath,
        targetRootRealPath: targetEvidence.rootRealPath,
        targetRootDeviceId: targetEvidence.rootDeviceId,
        targetRootInode: targetEvidence.rootInode,
        targetRelativePath: targetEvidence.relativePath,
        domain: input.domain,
        strategy: input.strategy,
        preserveSource: input.preserveSource,
        ownershipExpectation: input.ownershipExpectation,
        identityRevision: input.identityRevision ?? null,
        representationTarget: input.representationTarget ?? null,
        episodeTargets: input.episodeTargets ?? [],
        storageDeltaBytes: input.storageDeltaBytes,
        ops: input.ops,
        warnings: input.warnings,
        status: "pending",
        resultReason: null,
      });
    }

    const planHash = hashPlanItems(stored);
    const totalDelta = stored.reduce((a, b) => a + b.storageDeltaBytes, 0);
    const opCount = stored.reduce((a, b) => a + b.ops.length, 0);

    await this.db.transaction().execute(async (trx) => {
      if (admit) await admit(trx);
      await trx
        .insertInto("workbench_plans")
        .values({
          id: planId,
          plan_hash: planHash,
          status: "reviewed",
          origin: ctx.origin,
          origin_ref: ctx.originRef ?? null,
          operation_count: opCount,
          total_storage_delta_bytes: totalDelta,
          safe_mode_at_review: ctx.safeMode ? 1 : 0,
          conflicts: null,
          created_by: ctx.createdBy ?? null,
          created_at: now,
          updated_at: now,
          executed_at: null,
          job_id: null,
        })
        .execute();
      for (const item of stored) {
        await trx
          .insertInto("workbench_plan_items")
          .values({
            id: item.id,
            plan_id: planId,
            position: item.position,
            source_path: item.sourcePath,
            source_device_id: item.sourceDeviceId,
            source_inode: item.sourceInode,
            source_type: item.sourceType,
            source_size_bytes: item.sourceSizeBytes,
            source_content_sha256: item.sourceContentSha256,
            target_path: item.targetPath,
            target_device_id: item.targetDeviceId,
            target_root: item.targetRoot,
            target_root_real_path: item.targetRootRealPath,
            target_root_device_id: item.targetRootDeviceId,
            target_root_inode: item.targetRootInode,
            target_relative_path: item.targetRelativePath,
            domain: item.domain,
            strategy: item.strategy,
            preserve_source: item.preserveSource ? 1 : 0,
            ownership_expectation: item.ownershipExpectation,
            identity_revision: item.identityRevision,
            representation_target: item.representationTarget,
            episode_targets: JSON.stringify(item.episodeTargets),
            storage_delta_bytes: item.storageDeltaBytes,
            ops: JSON.stringify(item.ops),
            warnings: JSON.stringify(item.warnings),
            status: item.status,
            result_reason: null,
            import_plan_id: null,
          })
          .execute();
      }
      if (admit) await admit(trx);
    });

    return {
      id: planId,
      planHash,
      status: "reviewed",
      origin: ctx.origin,
      originRef: ctx.originRef ?? null,
      operationCount: opCount,
      totalStorageDeltaBytes: totalDelta,
      safeModeAtReview: ctx.safeMode,
      conflicts: [],
      createdAt: now,
      updatedAt: now,
      executedAt: null,
      jobId: null,
      items: stored,
    };
  }

  async load(planId: string): Promise<StoredPlan | null> {
    const row = await this.db
      .selectFrom("workbench_plans")
      .selectAll()
      .where("id", "=", planId)
      .executeTakeFirst();
    if (!row) return null;
    const itemRows = await this.db
      .selectFrom("workbench_plan_items")
      .selectAll()
      .where("plan_id", "=", planId)
      .orderBy("position")
      .execute();
    return {
      id: row.id,
      planHash: row.plan_hash,
      status: row.status,
      origin: row.origin,
      originRef: row.origin_ref,
      operationCount: Number(row.operation_count),
      totalStorageDeltaBytes: Number(row.total_storage_delta_bytes),
      safeModeAtReview: Number(row.safe_mode_at_review) === 1,
      conflicts: row.conflicts ? (JSON.parse(row.conflicts) as PlanConflict[]) : [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      executedAt: row.executed_at,
      jobId: row.job_id,
      items: itemRows.map((i) => ({
        id: i.id,
        position: Number(i.position),
        sourcePath: i.source_path,
        sourceDeviceId: i.source_device_id,
        sourceInode: i.source_inode,
        sourceType: i.source_type,
        sourceSizeBytes: Number(i.source_size_bytes),
        sourceContentSha256: i.source_content_sha256,
        targetPath: i.target_path,
        targetDeviceId: i.target_device_id,
        targetRoot: i.target_root,
        targetRootRealPath: i.target_root_real_path,
        targetRootDeviceId: i.target_root_device_id,
        targetRootInode: i.target_root_inode,
        targetRelativePath: i.target_relative_path,
        domain: i.domain,
        strategy: i.strategy as ImportStrategy,
        preserveSource: Number(i.preserve_source) === 1,
        ownershipExpectation: i.ownership_expectation,
        identityRevision: i.identity_revision,
        representationTarget: i.representation_target,
        episodeTargets: i.episode_targets ? (JSON.parse(i.episode_targets) as string[]) : [],
        storageDeltaBytes: Number(i.storage_delta_bytes),
        ops: JSON.parse(i.ops) as string[],
        warnings: i.warnings ? (JSON.parse(i.warnings) as string[]) : [],
        status: i.status,
        resultReason: i.result_reason,
      })),
    };
  }

  /**
   * Re-verify a reviewed plan against the live system. Every recorded expectation is checked; each
   * divergence is a typed conflict with remediation. This is what makes "the operator reviewed a
   * specific effect" enforceable rather than aspirational.
   */
  async verify(
    plan: StoredPlan,
    probes: {
      /** current ownership expectation string for a source path */
      ownershipOf?: (sourcePath: string) => Promise<string>;
      /** current representation target for an item, if the domain tracks one */
      representationOf?: (item: StoredPlanItem) => Promise<string | null>;
      /** undefined skips a domain; null is an unprovable participating revision. */
      identityRevisionOf?: (item: StoredPlanItem) => Promise<string | null | undefined>;
    } = {}
  ): Promise<PlanConflict[]> {
    const conflicts: PlanConflict[] = [];

    for (const item of plan.items) {
      if (item.status === "imported") {
        // This item's effect already happened. A MOVE may have consumed its source and the
        // target is expected to exist. Revalidate the retained output; never replay the effect.
        const conflict = await this.verifyImportedTarget(item);
        if (conflict) conflicts.push(conflict);
        continue;
      }
      if (probes.identityRevisionOf) {
        const current = await probes.identityRevisionOf(item).catch(() => null);
        if (current !== undefined && (current === null || current !== item.identityRevision)) {
          conflicts.push({
            code: "PLAN_STALE",
            itemId: item.id,
            sourcePath: item.sourcePath,
            message:
              "The domain resolution settings changed or cannot be verified against this review.",
            remediation: "Re-analyze the source and review a new immutable plan.",
          });
          continue;
        }
      }
      const targetConflict = await this.verifyTargetContainment(item);
      if (targetConflict) {
        conflicts.push(targetConflict);
        continue;
      }
      // --- source object + full-content fence ---
      const sourceConflict = await this.verifySourceContent(item);
      if (sourceConflict) {
        conflicts.push(sourceConflict);
        continue;
      }

      // --- target must still be absent (it was planned as a new placement) ---
      const targetIdentity = await lstatSourceIdentity(item.targetPath).catch(() => null);
      const registration =
        item.strategy === "register" &&
        /^(movie|episode)-slot:/.test(item.representationTarget ?? "") &&
        item.sourcePath === item.targetPath &&
        (item.domain === "movie" || item.domain === "episode");
      if (targetIdentity && !registration) {
        conflicts.push({
          code: "TARGET_EXISTS",
          itemId: item.id,
          sourcePath: item.sourcePath,
          message: `a file appeared at the reviewed target since planning: ${item.targetPath}`,
          remediation:
            "Inspect the existing target: keep it, plan an explicit replacement/upgrade, or choose a different target.",
        });
        continue;
      }

      if (item.strategy === "register") {
        if (!registration || !targetIdentity || targetIdentity.type !== "file")
          conflicts.push({
            code: "PLAN_STALE",
            itemId: item.id,
            sourcePath: item.sourcePath,
            message:
              "Registration requires the exact reviewed existing source at its original path.",
            remediation: "Re-analyze and review an in-place video registration.",
          });
        // There is no placement or additional storage reservation for a metadata-only binding.
      }
      // --- strategy fidelity: the approved effect must still be the achievable effect ---
      const targetDevice = await deviceOfTargetPath(item.targetPath);
      if (
        item.strategy === "hardlink" &&
        targetDevice !== null &&
        targetDevice !== item.sourceDeviceId
      ) {
        conflicts.push({
          code: "CROSS_FILESYSTEM",
          itemId: item.id,
          sourcePath: item.sourcePath,
          message:
            "the approved hardlink would now cross a filesystem boundary and become a byte-doubling copy",
          remediation:
            "Re-plan with an explicit copy strategy if you accept the duplication, or choose a target on the source filesystem.",
        });
        continue;
      }
      if (
        item.targetDeviceId !== null &&
        targetDevice !== null &&
        targetDevice !== item.targetDeviceId
      ) {
        conflicts.push({
          code: "CROSS_FILESYSTEM",
          itemId: item.id,
          sourcePath: item.sourcePath,
          message: "the target filesystem changed since the plan was reviewed",
          remediation: "Re-plan so the storage effects are recalculated for the current topology.",
        });
        continue;
      }

      // --- free space for effects that actually consume bytes ---
      if (item.storageDeltaBytes > 0) {
        const free = await freeBytes(await existingAncestor(item.targetPath)).catch(() => null);
        if (free !== null && free < item.storageDeltaBytes) {
          conflicts.push({
            code: "INSUFFICIENT_SPACE",
            itemId: item.id,
            sourcePath: item.sourcePath,
            message: `target has ${free} bytes free but the plan needs ${item.storageDeltaBytes}`,
            remediation: "Free space on the target, or choose a target with capacity.",
          });
          continue;
        }
      }

      // --- ownership expectation (a new seeder/cross-seed changes what is safe) ---
      if (probes.ownershipOf) {
        const current = await probes.ownershipOf(item.sourcePath).catch(() => null);
        if (current !== null && current !== item.ownershipExpectation) {
          conflicts.push({
            code: "OWNERSHIP_CONFLICT",
            itemId: item.id,
            sourcePath: item.sourcePath,
            message: `ownership changed since review (reviewed "${item.ownershipExpectation}", now "${current}")`,
            remediation:
              "Re-plan: a source that gained or lost an owner may need a different preserve/move decision.",
          });
          continue;
        }
      }

      // --- representation target must still be the one that was approved ---
      if (probes.representationOf && item.representationTarget !== null) {
        const current = await probes.representationOf(item).catch(() => null);
        if (current !== null && current !== item.representationTarget) {
          conflicts.push({
            code: "REPRESENTATION_CONFLICT",
            itemId: item.id,
            sourcePath: item.sourcePath,
            message: `the representation target changed since review (reviewed "${item.representationTarget}", now "${current}")`,
            remediation:
              "Re-plan against the current representation so a file cannot land in a slot it was not approved for.",
          });
        }
      }
    }

    return conflicts;
  }

  async verifyImportedTarget(item: StoredPlanItem): Promise<PlanConflict | null> {
    const containment = await this.verifyTargetContainment(item);
    if (containment) return containment;
    const target = await sourceContentSnapshot(item.targetPath).catch(() => null);
    if (
      !item.sourceContentSha256 ||
      !target ||
      target.identity.sizeBytes !== item.sourceSizeBytes ||
      target.sha256 !== item.sourceContentSha256
    )
      return {
        code: "PLAN_STALE",
        itemId: item.id,
        sourcePath: item.sourcePath,
        message: "A completed item's retained target no longer proves the reviewed bytes.",
        remediation:
          "Inspect the completed target and its journal; review a new plan for unfinished items.",
      };
    return null;
  }

  async verifyTargetContainment(item: StoredPlanItem): Promise<PlanConflict | null> {
    if (
      !item.targetRootRealPath ||
      !item.targetRootDeviceId ||
      !item.targetRootInode ||
      item.targetRelativePath === null
    ) {
      return {
        code: "PLAN_STALE",
        itemId: item.id,
        sourcePath: item.sourcePath,
        message: "reviewed target containment evidence is missing",
        remediation: "Build and review a new Workbench plan.",
      };
    }
    const evidence: TargetContainmentEvidence = {
      rootPath: item.targetRoot,
      rootRealPath: item.targetRootRealPath,
      rootDeviceId: item.targetRootDeviceId,
      rootInode: item.targetRootInode,
      relativePath: item.targetRelativePath,
      targetPath: item.targetPath,
    };
    if (await verifyTargetContainment(evidence)) return null;
    return {
      code: "PLAN_STALE",
      itemId: item.id,
      sourcePath: item.sourcePath,
      message: "the reviewed target root or parent path changed before execution",
      remediation: "Restore the registered root or build and review a new Workbench plan.",
    };
  }

  /**
   * Verify the source binding independently so the executor can repeat this fence immediately
   * before a domain callback or File Operation Journal materialization. Legacy plan items without a
   * digest are deliberately non-executable: their reviewed content cannot be proven.
   */
  async verifySourceContent(item: StoredPlanItem): Promise<PlanConflict | null> {
    const identity = await lstatSourceIdentity(item.sourcePath).catch(() => null);
    if (!identity) {
      return {
        code: "SOURCE_MISSING",
        itemId: item.id,
        sourcePath: item.sourcePath,
        message: "the reviewed source no longer exists",
        remediation: "Re-discover the source and build a new plan.",
      };
    }
    const reviewedIdentity: SourceObjectIdentity = {
      deviceId: item.sourceDeviceId,
      inode: item.sourceInode,
      type: item.sourceType as SourceObjectIdentity["type"],
      sizeBytes: item.sourceSizeBytes,
    };
    if (!sameSourceObject(identity, reviewedIdentity)) {
      return {
        code: "SOURCE_CHANGED",
        itemId: item.id,
        sourcePath: item.sourcePath,
        message:
          "the object at the source path is not the one that was reviewed (device/inode/type/size changed)",
        remediation:
          "Re-analyze the source and build a new plan; the reviewed effects no longer describe this file.",
      };
    }
    if (!item.sourceContentSha256) {
      return {
        code: "PLAN_STALE",
        itemId: item.id,
        sourcePath: item.sourcePath,
        message: "the reviewed plan predates the required full source-content digest",
        remediation: "Build and review a new plan so every source is cryptographically bound.",
      };
    }

    const snapshot = await sourceContentSnapshot(item.sourcePath).catch(() => null);
    if (!snapshot || !sameSourceObject(snapshot.identity, reviewedIdentity)) {
      return {
        code: "SOURCE_CHANGED",
        itemId: item.id,
        sourcePath: item.sourcePath,
        message: "the reviewed source changed while its content was being verified",
        remediation:
          "Stop writers touching the source, then re-analyze it and build a new reviewed plan.",
      };
    }
    if (snapshot.sha256 !== item.sourceContentSha256) {
      return {
        code: "SOURCE_CHANGED",
        itemId: item.id,
        sourcePath: item.sourcePath,
        message:
          "the source bytes differ from the content reviewed for this plan (full SHA-256 mismatch)",
        remediation:
          "Re-analyze the source and build a new plan; same-path/same-size rewrites are never inherited by an old approval.",
      };
    }
    return null;
  }

  /** Persist verification output and flip the plan to stale when anything diverged. */
  async recordConflicts(planId: string, conflicts: PlanConflict[]): Promise<void> {
    await this.db
      .updateTable("workbench_plans")
      .set({
        conflicts: conflicts.length > 0 ? JSON.stringify(conflicts) : null,
        status: conflicts.length > 0 ? "stale" : "reviewed",
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", planId)
      .execute();
  }

  async markExecuting(planId: string, jobId: string | null): Promise<void> {
    await this.db
      .updateTable("workbench_plans")
      .set({ status: "executing", job_id: jobId, updated_at: new Date().toISOString() })
      .where("id", "=", planId)
      .execute();
  }

  async markExecuted(planId: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .updateTable("workbench_plans")
      .set({ status: "executed", executed_at: now, updated_at: now })
      .where("id", "=", planId)
      .execute();
  }

  async recordItemResult(
    itemId: string,
    status: string,
    reason: string | null,
    importPlanId: string | null
  ): Promise<void> {
    await this.db
      .updateTable("workbench_plan_items")
      .set({ status, result_reason: reason, import_plan_id: importPlanId })
      .where("id", "=", itemId)
      .execute();
  }

  async list(limit = 50): Promise<StoredPlan[]> {
    const rows = await this.db
      .selectFrom("workbench_plans")
      .select(["id"])
      .orderBy("created_at", "desc")
      .limit(limit)
      .execute();
    const out: StoredPlan[] = [];
    for (const row of rows) {
      const plan = await this.load(row.id);
      if (plan) out.push(plan);
    }
    return out;
  }
}

/** The target root a path belongs to, for recording plan topology. */
export function rootOf(targetPath: string, roots: Record<string, string>): string {
  for (const [, rootPath] of Object.entries(roots)) {
    const rel = path.relative(rootPath, targetPath);
    if (rel !== "" && !path.isAbsolute(rel) && !rel.split(path.sep).includes("..")) return rootPath;
  }
  return path.dirname(targetPath);
}
