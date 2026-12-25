import { randomUUID } from "node:crypto";
import { capturePlacementIdentity, type PlacementIdentity } from "./placement-identity.js";
import { documentAnalysisIsStale } from "./document-analysis.js";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type {
  Db,
  Database,
  Transaction,
  FileOperationsTable,
  FileOperationKind,
} from "@mediarr/database";
import { isPostgresDb, nowIso, sql } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  copyToPartial,
  fenceIdentity,
  fsyncDirectory,
  lstatFence,
  sameFence,
  freeBytes,
  existingAncestor,
  hardlink,
  partialPathFor,
  placePartial,
  quickHash,
  reflink,
  sourceContentSnapshot,
  statIdentity,
  lstatSourceIdentity,
  sameSourceObject,
  verifiedMove,
  MoveSourceChangedAtRenameError,
  PlacementTargetOccupiedError,
  LinkedMoveIncompleteError,
  LinkedSourceReplacedError,
  LinkFallbackCrossDeviceError,
  linkedMoveParkedPath,
  observeIdentityFence,
  retireLinkedSource,
  type LinkedMoveIntent,
  type ContentFence,
  type CopyReceipt,
  type SourceObjectIdentity,
} from "./fsops.js";
import { isCopiedMove, type ImportPlan, type PlannedFile } from "./plan.js";
import { directPlacementMountsMatch } from "./mount-boundary.js";
import { hasProtectedFileClaim } from "./ownership.js";
import type { TargetContainmentEvidence } from "./target-containment.js";
import { ensureReviewedTargetDirectory } from "./reviewed-directory.js";
import { reviewedRelocationSupport } from "./relocation-support.js";
import {
  retireCopiedSource,
  copiedSourceRetirementToken,
  type CopiedSourceRetirement,
} from "./copied-source-retirement.js";

interface StepExpectation {
  placementIdentity?: PlacementIdentity;
  copiedSourceRetirement?: CopiedSourceRetirement;
  targetReceipt?: TargetReceipt;
  sizeBytes: number;
  quickHash: string;
  strategy: PlannedFile["strategy"];
  moveMode?: "copy-verify-retire";
  /** how a place step places: rename the verified partial, or rename the source directly
   * (same-device move only) */
  placeMode?: "partial" | "rename-source";
  /** V3-H8 — the source object identity captured at plan time; re-checked before every
   * source-consuming syscall so a same-path-different-inode replacement is refused. */
  sourceInode?: string;
  sourceDevice?: string;
  sourceLinkCount?: number;
  sourceType?: "file" | "dir" | "symlink" | "other";
  /** Full source-content fence for an operator-reviewed Workbench import. */
  sourceContentSha256?: string;
  /**
   * S7 — runtime write-ahead evidence of a link(2)+unlink(2) same-device move (filesystems without
   * renameat2(RENAME_NOREPLACE), e.g. Unraid shfs). Journaled before the link; removed when the step
   * is marked done, so completed journals keep their plan-materialized shape.
   */
  linkMoveIntent?: LinkedMoveIntent;
}

export interface TargetReceipt {
  deviceId: string;
  inode: string;
  type: "file";
  sizeBytes: number;
  sha256: string;
}

/**
 * V4-J1 — step kinds that operate ON the source object (read it for hardlink/reflink/copy, or
 * consume it for move/unlink). Each requires a captured source identity so the pre-syscall fence can
 * refuse a same-path-different-inode replacement. `place` consumes the source ONLY in rename-source
 * mode; `mkdir`/`verify`/`recycle` do not touch the plan's source object.
 */
const SOURCE_CONSUMING_KINDS = new Set<FileOperationKind>([
  "hardlink",
  "reflink",
  "copy",
  "unlink",
  "place",
]);

export class SimulatedCrashError extends Error {
  constructor(step: number) {
    super(`simulated crash at step ${step}`);
    this.name = "SimulatedCrashError";
  }
}

class ImportBoundaryReviewError extends Error {}

/** S4/P2-2 — this execution no longer owns its plan (the sweep or another executor took it over). */
export class ImportLeaseLostError extends Error {
  constructor() {
    super("IMPORT_EXECUTION_LEASE_LOST: another owner took this plan over; execution stopped");
    this.name = "ImportLeaseLostError";
  }
}

/** S4 — this process's executor identity for plan execution leases. */
const EXECUTION_OWNER = randomUUID();
/** S4 — an execution lease is renewed every 30 s and expires 2 min after its owner stops. */
export const IMPORT_EXECUTION_LEASE_MS = 120_000;
const IMPORT_EXECUTION_RENEW_MS = 30_000;

type LinkedFreshMove = {
  sourcePath: string;
  targetPath: string;
  proof: { fence: ContentFence; sha256: string };
};

type OwnedArtifact = { identity: SourceObjectIdentity; sha256: string; fence?: ContentFence };

export interface ExecutionReport {
  status: "completed" | "failed" | "needs_review";
  reason?: string;
  /** Typed signal for callers that must stale an immutable reviewed plan and stop its batch. */
  sourceChanged?: boolean;
  importedFiles: { targetPath: string; sourcePath: string }[];
}

export interface FreshArtifactCreation {
  planId: string;
  stepIndex: number;
  sourcePath: string;
  path: string;
  identity: SourceObjectIdentity;
  handle: FileHandle;
}

export interface ExecutorOptions {
  /** Opt-in metadata receipt for video release-claim observations; no full-file hashing. */
  capturePlacementIdentity?: boolean;
  /** Root-move-only opt-in: exact reviewed roots for a digest-bound cross-device relocation. */
  reviewedCrossDeviceMoves?: {
    sourcePath: string;
    targetPath: string;
    sourceContainment: TargetContainmentEvidence;
    targetContainment: TargetContainmentEvidence;
  }[];
  /** Relocation of one independently verified durable rendition mapping; never deletion authority. */
  reviewedMusicRenditionRenamePlanId?: string;
  /** Exact single-file root witness for no-follow Linux parent creation. */
  directoryContainment?: TargetContainmentEvidence;
  /** Trusted guarded derivation only; exact immutable copy/placement scope is independently checked. */
  stagedDerivationId?: string;
  /** Immutable reviewed root for Linux descriptor-owned copy creation. */
  freshCopyContainment?: TargetContainmentEvidence;
  /** Wholly unstarted reviewed imports only; never adopt or clean up unknown artifacts. */
  requireFreshArtifacts?: boolean;
  /** Linux fresh copy-only plans: persist ownership before bytes. Caller closes retained handles. */
  onFreshArtifactCreated?: (artifact: FreshArtifactCreation) => Promise<void>;
  /** Exact fresh moves only; transfer a retained producer handle before placed-object checks. */
  afterFreshSourceRetired?: (
    sourcePath: string,
    targetPath: string,
    expected: ContentFence
  ) => Promise<void>;
  signal?: AbortSignal;
  /** Explicit operator recovery of identity- and digest-bound same-device moves only. */
  resumeReviewedMoves?: boolean;
  anchorMoveParents?: boolean;
  /** V3-C1 — REQUIRED broker-bound authorizer. `execute()` obtains a FILESYSTEM_WRITE capability from
   * it before touching the filesystem; a null result (mode denies) fails the plan closed, and the raw
   * placement/move syscalls run only under an asserted capability. Production supplies a broker-bound
   * function; tests use the testWriteAuthorizer helper from the storage testing entrypoint. */
  authorizeWrite: () => Promise<EffectCapability | null>;
  /** Optional immutable-plan fence, re-run immediately before every target-affecting step. */
  verifyTarget?: (targetPath: string) => Promise<boolean>;
  /** Admit each journal transition in its transaction; retired owners cannot record late outcomes. */
  guardJournalWrite?: (transaction: Db, planId: string) => Promise<void>;
  /** test-only crash injection */
  failpoint?: { stepIndex: number; when: "after-execute" | "after-mark" };
  /** Test-only seam immediately before the kernel no-replace same-device move. */
  beforeMoveRename?: (sourcePath: string, targetPath: string) => Promise<void>;
  maxVerifyRetries?: number;
  /** override free-space probing per volume root — lets tests exercise per-filesystem reservation
   * limits deterministically without needing multiple real mounts. Defaults to the real statfs. */
  freeBytesFn?: (volumeRoot: string) => Promise<number | null>;
  /** V3-H11 — on PostgreSQL the reservation set is serialized with a transaction advisory lock so
   * concurrent plans on the same filesystem cannot both pass the capacity check and overcommit. On
   * SQLite the single writer serializes it. Defaults to sqlite. */
  dialect?: "sqlite" | "postgres";
  /** test-only: throw AFTER the first per-device reservation row is inserted, to prove the whole set
   * rolls back atomically (nothing partial survives). */
  reservationFailpoint?: { afterDeviceIndex: number };
}

/** Pure materialization shared by journal creation and original-plan evidence validation. */
export function importOperationsForPlan(plan: ImportPlan): Omit<FileOperationsTable, "id">[] {
  let index = 0;
  const steps: Omit<FileOperationsTable, "id">[] = [];
  const add = (
    kind: FileOperationKind,
    file: PlannedFile,
    overrides: Partial<Pick<FileOperationsTable, "source_path" | "target_path">> = {},
    placeMode?: "partial" | "rename-source"
  ): void => {
    const expected: StepExpectation = {
      sizeBytes: file.sizeBytes,
      quickHash: file.sourceQuickHash,
      strategy: file.strategy,
      ...(file.moveMode ? { moveMode: file.moveMode } : {}),
      sourceInode: file.sourceInode,
      sourceDevice: file.sourceDevice,
      ...(file.sourceLinkCount === undefined ? {} : { sourceLinkCount: file.sourceLinkCount }),
      sourceType: file.sourceType,
      ...(file.sourceContentSha256 ? { sourceContentSha256: file.sourceContentSha256 } : {}),
      ...(placeMode ? { placeMode } : {}),
    };
    steps.push({
      plan_id: plan.id,
      step_index: index++,
      kind,
      source_path: overrides.source_path !== undefined ? overrides.source_path : file.sourcePath,
      target_path: overrides.target_path !== undefined ? overrides.target_path : file.targetPath,
      expected: JSON.stringify(expected),
      state: "pending",
      attempt: 0,
      started_at: null,
      finished_at: null,
      error: null,
    });
  };

  for (const file of plan.files) {
    if (file.moveMode !== undefined && (file.moveMode !== "copy-verify-retire" || file.strategy !== "move"))
      throw new Error("Invalid copied-move contract");
    add("mkdir", file, { source_path: null, target_path: path.dirname(file.targetPath) });
    switch (file.strategy) {
      case "hardlink":
        add("hardlink", file);
        break;
      case "reflink":
        add("reflink", file);
        add("verify", file);
        break;
      case "copy":
        add("copy", file);
        add("verify", file, { target_path: partialPathFor(file.targetPath) });
        add("place", file, {}, "partial");
        add("verify", file);
        break;
      case "move":
        if (isCopiedMove(file)) {
          add("copy", file);
          add("verify", file, { target_path: partialPathFor(file.targetPath) });
          add("place", file, {}, "partial");
          add("verify", file);
          add("unlink", file);
        } else {
          add("place", file, {}, "rename-source"); // same-device atomic rename source -> target
          add("verify", file);
        }
        break;
    }
  }
  return steps;
}

/**
 * Journal-backed plan executor. ALL state lives in `import_plans`/`file_operations` plus the real
 * filesystem — an executor instance holds nothing that survives a step, so resuming after a
 * crash is the same code path as normal execution. Fail-closed rules:
 * - a plan with unresolved collisions refuses to execute;
 * - a source is only unlinked after the placed target re-verifies;
 * - any state the journal cannot explain becomes `needs_review`, never a guess.
 */
export class ImportExecutor {
  /**
   * S3 — per-execution content proofs: a full digest established for an exact fence (dev, ino,
   * size, nlink, mtimeNs). Later fences within the same execution reuse it instead of re-reading
   * every byte; a fence mismatch (or a resumed execution, which starts empty) hashes again.
   */
  #proven = new Map<string, { fence: ContentFence; sha256: string }>();
  /** S6 — copy receipts by final target path (also persisted in import_partial_artifacts). */
  #copyReceipts = new Map<string, CopyReceipt>();
  /** P2-2 — the current execution's lease token and its internal abort (lease lost). */
  #leaseOwner: string | undefined;
  #leaseAbort: AbortController | undefined;
  #activeSignal: AbortSignal | undefined;

  get #signal(): AbortSignal | undefined {
    return this.#activeSignal ?? this.options.signal;
  }

  /** P2-2 — refuse to continue a destructive step once another owner holds this plan's lease. */
  async #assertLeaseOwned(planId: string): Promise<void> {
    if (!this.#leaseOwner) return;
    const row = await this.db
      .selectFrom("import_plan_executions")
      .select("owner")
      .where("plan_id", "=", planId)
      .executeTakeFirst();
    if (row?.owner !== this.#leaseOwner) {
      const lost = new ImportLeaseLostError();
      this.#leaseAbort?.abort(lost);
      throw lost;
    }
  }

  constructor(
    private readonly db: Db,
    private readonly options: ExecutorOptions
  ) {}

  #remember(filePath: string, fence: ContentFence, sha256: string): void {
    if (fence.type === "file" && /^[a-f0-9]{64}$/.test(sha256))
      this.#proven.set(path.resolve(filePath), { fence, sha256 });
  }

  /** The proof for `filePath` when its CURRENT fence still equals the proven one. */
  async #provenEntry(
    filePath: string,
    sha256?: string
  ): Promise<{ fence: ContentFence; sha256: string } | null> {
    const entry = this.#proven.get(path.resolve(filePath));
    if (!entry || (sha256 !== undefined && entry.sha256 !== sha256)) return null;
    const current = await lstatFence(filePath).catch(() => null);
    if (!current || !sameFence(current, entry.fence)) {
      this.#proven.delete(path.resolve(filePath));
      return null;
    }
    return entry;
  }

  /** Persists the plan and materializes its journal steps. Idempotent per plan id. */
  async createPlan(
    plan: ImportPlan,
    onMaterialized?: (transaction: Transaction<Database>) => Promise<void>
  ): Promise<void> {
    const existing = await this.db
      .selectFrom("import_plans")
      .select(["id"])
      .where("id", "=", plan.id)
      .executeTakeFirst();
    if (existing) return;

    const now = nowIso();
    const steps = importOperationsForPlan(plan);
    // R2.1: materialize the plan + ALL its file operations in ONE transaction. A crash mid-
    // materialization rolls back to nothing — there is never an apparently-valid partial plan a retry
    // could execute. `op_count` records the complete step count so execute() can refuse any plan whose
    // operations are incomplete (defense in depth beyond the transaction).
    const materialize = async (trx: Transaction<Database>) => {
      await trx
        .insertInto("import_plans")
        .values({
          id: plan.id,
          status: "planned",
          plan: JSON.stringify(plan),
          correlation_id: plan.correlationId,
          created_at: now,
          updated_at: now,
          completed_at: null,
          error: null,
          op_count: steps.length,
        })
        .execute();
      for (const step of steps) {
        await trx
          .insertInto("file_operations")
          .values({ id: randomUUID(), ...step })
          .execute();
      }
      await onMaterialized?.(trx);
    };
    if (this.db.isTransaction) await materialize(this.db as Transaction<Database>);
    else await this.db.transaction().execute(materialize);
  }

  /** Executes (or resumes) a plan. Safe to call repeatedly and after process restarts. */
  async execute(planId: string): Promise<ExecutionReport> {
    this.#signal?.throwIfAborted();
    this.#proven = new Map();
    this.#copyReceipts = new Map();
    const artifacts = this.options.requireFreshArtifacts
      ? new Map<string, OwnedArtifact>()
      : undefined;
    const planRow = await this.db
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", planId)
      .executeTakeFirst();
    if (!planRow) throw new Error(`Unknown plan ${planId}`);
    if (planRow.status === "completed") {
      if (artifacts)
        return {
          status: "needs_review",
          reason: "Fresh execution cannot adopt a completed journal",
          importedFiles: [],
        };
      return { status: "completed", importedFiles: await this.#importedFiles(planId) };
    }
    // V4-J1 — fail-closed legacy-plan guard, BEFORE any capability is minted or syscall runs. A plan
    // whose completeness is unprovable (NULL op_count, predating atomic materialization) or that carries
    // a source-consuming operation with NO captured source identity (predating the H8 source-object
    // fence) is REFUSED unconditionally: executing it could hardlink/move/delete a DIFFERENT object than
    // the operator reviewed. It is marked `invalidated` (terminal) and must be replanned — never guessed.
    if (planRow.status === "invalidated") {
      return {
        status: "failed",
        reason: planRow.error ?? "INVALIDATED_REPLAN_REQUIRED",
        importedFiles: [],
      };
    }
    const refusal = await this.#legacyPlanRefusal(planRow);
    if (refusal) {
      await this.#setPlanStatus(planId, "invalidated", `INVALIDATED_REPLAN_REQUIRED: ${refusal}`);
      return {
        status: "failed",
        reason: `INVALIDATED_REPLAN_REQUIRED: ${refusal}`,
        importedFiles: [],
      };
    }
    const plan = JSON.parse(planRow.plan) as ImportPlan;
    if (this.options.reviewedCrossDeviceMoves?.length) {
      const refusal = await reviewedRelocationSupport(this.options.reviewedCrossDeviceMoves);
      if (refusal) return { status: "needs_review", reason: refusal, importedFiles: [] };
    }
    if (
      this.options.directoryContainment &&
      (process.platform !== "linux" ||
        plan.files.length !== 1 ||
        this.options.directoryContainment.targetPath !== plan.files[0]?.targetPath)
    )
      return {
        status: "needs_review",
        reason: "Reviewed directory creation requires Linux and an exact single-file target",
        importedFiles: [],
      };
    if (
      this.options.onFreshArtifactCreated &&
      (!this.options.requireFreshArtifacts ||
        !plan.captureTargetIdentity ||
        plan.files.some(
          (file) =>
            file.strategy !== "copy" || !/^[a-f0-9]{64}$/.test(file.sourceContentSha256 ?? "")
        ))
    )
      return {
        status: "needs_review",
        reason: "Descriptor retention requires fresh digest-bound copy-only execution",
        importedFiles: [],
      };
    if (this.options.onFreshArtifactCreated && process.platform !== "linux")
      return {
        status: "needs_review",
        reason: "Descriptor-owned staged placement is supported only on Linux",
        importedFiles: [],
      };
    if (
      this.options.onFreshArtifactCreated &&
      (!this.options.freshCopyContainment ||
        plan.files.length !== 1 ||
        this.options.freshCopyContainment.targetPath !== plan.files[0]?.targetPath)
    )
      return {
        status: "needs_review",
        reason: "Descriptor-owned copy requires its reviewed root",
        importedFiles: [],
      };
    // V3-C1: authorize the FILESYSTEM_WRITE before any placement/move/unlink. The broker-bound
    // authorizer re-evaluates the runtime mode (deny-all denies); a null result fails the plan closed,
    // and the raw placement syscalls below run only under an asserted capability. Fail-closed even if a
    // developer reaches the executor directly — a plan cannot mutate the library without central
    // authorization.
    const writeCap = await this.options.authorizeWrite();
    this.#signal?.throwIfAborted();
    if (!writeCap) {
      await this.#setPlanStatus(
        planId,
        "failed",
        "filesystem write not authorized (runtime mode denied)"
      );
      return { status: "failed", reason: "filesystem_write_denied", importedFiles: [] };
    }
    assertCapability(writeCap, "FILESYSTEM_WRITE", "import.execute");
    // S4/P1-1 — own the plan BEFORE any preflight (completeness, digest re-checks, reservation):
    // the interrupted-import sweep only ever acts on an expired lease, never on a live preflight.
    const lease = await this.#acquireExecutionLease(planId);
    try {
      return await this.#executeLeased(planId, planRow, plan, artifacts);
    } catch (err) {
      if (err instanceof ImportLeaseLostError)
        return { status: "failed", reason: err.message, importedFiles: [] };
      throw err;
    } finally {
      await lease.release().catch(() => undefined);
    }
  }

  async #executeLeased(
    planId: string,
    planRow: { op_count: number | null; status: string },
    plan: ImportPlan,
    artifacts: Map<string, OwnedArtifact> | undefined
  ): Promise<ExecutionReport> {
    // R2.1 completeness guard: refuse a plan whose file operations are incomplete (defense in depth —
    // a partial plan should be impossible given atomic materialization, but never execute one).
    if (planRow.op_count != null) {
      const opCount = await this.db
        .selectFrom("file_operations")
        .select((e) => e.fn.countAll<number>().as("n"))
        .where("plan_id", "=", planId)
        .executeTakeFirstOrThrow();
      if (Number(opCount.n) !== planRow.op_count) {
        await this.#setPlanStatus(
          planId,
          "needs_review",
          `plan not fully materialized (${Number(opCount.n)}/${planRow.op_count} operations)`
        );
        return { status: "needs_review", reason: "plan not fully materialized", importedFiles: [] };
      }
    }
    if (artifacts) {
      const operations = await this.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", planId)
        .orderBy("step_index", "asc")
        .execute();
      if (
        !plan.captureTargetIdentity ||
        plan.files.some((file) => !/^[a-f0-9]{64}$/.test(file.sourceContentSha256 ?? "")) ||
        !["planned", "failed", "needs_review"].includes(planRow.status) ||
        operations.length !== importOperationsForPlan(plan).length ||
        operations.some(
          (step) =>
            !this.#freshStepMatches(plan, step) ||
            step.state !== "pending" ||
            step.attempt !== 0 ||
            step.started_at !== null ||
            step.finished_at !== null ||
            step.error !== null
        )
      )
        return {
          status: "needs_review",
          reason: "Fresh execution requires wholly untouched journal evidence",
          importedFiles: [],
        };
    }

    if (plan.collisions.length > 0) {
      await this.#setPlanStatus(planId, "needs_review", "unresolved target collisions");
      return {
        status: "needs_review",
        reason: "unresolved target collisions",
        importedFiles: [],
      };
    }

    // A Workbench plan may carry a full reviewed digest. Re-check every such source before the
    // journal performs even its first mkdir/reservation effect, then again at each source-consuming
    // syscall below. Ordinary imports omit this optional stronger fence and retain existing behavior.
    for (const file of plan.files) {
      if (!file.sourceContentSha256) continue;
      if (
        this.options.resumeReviewedMoves &&
        plan.captureTargetIdentity &&
        (await this.#placedReviewedMove(plan.id, file))
      )
        continue;
      const mismatch = await this.#sourceReplaced(file.sourcePath, {
        sizeBytes: file.sizeBytes,
        quickHash: file.sourceQuickHash,
        strategy: file.strategy,
        sourceInode: file.sourceInode,
        sourceDevice: file.sourceDevice,
        sourceType: file.sourceType,
        sourceContentSha256: file.sourceContentSha256,
        ...(file.sourceLinkCount === undefined ? {} : { sourceLinkCount: file.sourceLinkCount }),
      });
      if (mismatch) {
        await this.#setPlanStatus(planId, "needs_review", `SOURCE_CHANGED: ${mismatch}`);
        return {
          status: "needs_review",
          reason: `SOURCE_CHANGED: ${mismatch}`,
          sourceChanged: true,
          importedFiles: [],
        };
      }
    }

    const reservationId = await this.#reserveSpace(plan);
    if (reservationId === "insufficient") {
      await this.#setPlanStatus(
        planId,
        "failed",
        "insufficient free space (including concurrent reservations)"
      );
      return { status: "failed", reason: "insufficient free space", importedFiles: [] };
    }
    if (reservationId === "set_incomplete") {
      // V3-H11: a prior reservation attempt left an incomplete set — fail closed, never proceed on a
      // partial reservation (the released rows are cleared; a fresh execute rebuilds the full set).
      await this.#setPlanStatus(
        planId,
        "failed",
        "RESERVATION_SET_INCOMPLETE: prior reservation interrupted mid-set"
      );
      return { status: "failed", reason: "RESERVATION_SET_INCOMPLETE", importedFiles: [] };
    }

    try {
      this.#signal?.throwIfAborted();
      await this.#setPlanStatus(planId, "executing");
      // Outer loop: a corrupt-copy retry resets steps to pending, so re-read and continue.
      retry: for (;;) {
        const steps = await this.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", planId)
          .orderBy("step_index", "asc")
          .execute();

        for (const step of steps) {
          if (step.state === "done") continue;
          let outcome: "done" | "needs_review" | "source_changed";
          try {
            outcome = await this.#runStep(plan, step, artifacts);
          } catch (err) {
            if (err instanceof RetryStepError) continue retry;
            throw err;
          }
          if (outcome === "needs_review" || outcome === "source_changed") {
            await this.#setPlanStatus(
              planId,
              "needs_review",
              `step ${step.step_index} (${step.kind}) needs review`
            );
            return {
              status: "needs_review",
              reason: `step ${step.step_index} (${step.kind})`,
              ...(outcome === "source_changed" ? { sourceChanged: true } : {}),
              importedFiles: [],
            };
          }
        }
        break;
      }

      if (artifacts) await this.#assertFreshArtifacts(plan, artifacts, true);
      this.#signal?.throwIfAborted();
      await this.#setPlanStatus(planId, "completed");
      return { status: "completed", importedFiles: await this.#importedFiles(planId) };
    } catch (err) {
      if (err instanceof SimulatedCrashError) throw err; // test crash: leave state exactly as-is
      // The new owner decides the plan's state; a superseded execution records nothing.
      if (err instanceof ImportLeaseLostError || this.#leaseAbort?.signal.aborted)
        throw new ImportLeaseLostError();
      if (err instanceof ImportBoundaryReviewError) {
        await this.#setPlanStatus(planId, "needs_review", err.message);
        return { status: "needs_review", reason: err.message, importedFiles: [] };
      }
      await this.#setPlanStatus(planId, "failed", (err as Error).message);
      return { status: "failed", reason: (err as Error).message, importedFiles: [] };
    } finally {
      await this.#releaseReservation(reservationId);
    }
  }

  /**
   * S4 — own the plan for this execution: an expired lease (owner crashed) lets the
   * interrupted-import sweep release reservations and remove recorded partials. A later execution
   * of the same plan simply takes the lease over (crash resume is the normal execution path).
   */
  async #acquireExecutionLease(planId: string): Promise<{ release: () => Promise<void> }> {
    const owner = `${EXECUTION_OWNER}:${randomUUID()}`;
    const expires = () => new Date(Date.now() + IMPORT_EXECUTION_LEASE_MS).toISOString();
    const abort = new AbortController();
    this.#leaseOwner = owner;
    this.#leaseAbort = abort;
    this.#activeSignal = this.options.signal
      ? AbortSignal.any([this.options.signal, abort.signal])
      : abort.signal;
    await this.db
      .insertInto("import_plan_executions")
      .values({ plan_id: planId, owner, started_at: nowIso(), lease_expires_at: expires() })
      .onConflict((oc) =>
        oc
          .column("plan_id")
          .doUpdateSet({ owner, started_at: nowIso(), lease_expires_at: expires() })
      )
      .execute();
    // A transaction-bound executor cannot interleave timer writes on its connection; such plans
    // complete inside their caller's transaction anyway.
    const timer = this.db.isTransaction
      ? undefined
      : setInterval(() => {
          // P2-2 — a renewal that updates no row means another owner took the plan over: stop.
          void this.db
            .updateTable("import_plan_executions")
            .set({ lease_expires_at: expires() })
            .where("plan_id", "=", planId)
            .where("owner", "=", owner)
            .executeTakeFirst()
            .then(
              (result) => {
                if (Number(result.numUpdatedRows) === 0) abort.abort(new ImportLeaseLostError());
              },
              () => undefined // a transient DB error is retried by the next renewal
            );
        }, IMPORT_EXECUTION_RENEW_MS);
    timer?.unref?.();
    return {
      release: async () => {
        if (timer) clearInterval(timer);
        this.#leaseOwner = undefined;
        this.#leaseAbort = undefined;
        this.#activeSignal = undefined;
        await this.db
          .deleteFrom("import_plan_executions")
          .where("plan_id", "=", planId)
          .where("owner", "=", owner)
          .execute();
      },
    };
  }

  #freshStepMatches(plan: ImportPlan, step: FileOperationsTable): boolean {
    const expected = importOperationsForPlan(plan)[step.step_index];
    return (
      !!expected &&
      step.plan_id === plan.id &&
      step.kind === expected.kind &&
      step.source_path === expected.source_path &&
      step.target_path === expected.target_path &&
      step.expected === expected.expected
    );
  }

  async #stagedDerivationScope(plan: ImportPlan, db = this.db): Promise<string | undefined> {
    const id = this.options.stagedDerivationId;
    if (id === undefined) return undefined;
    if (
      !id ||
      id.length > 256 ||
      !this.options.requireFreshArtifacts ||
      !this.options.guardJournalWrite ||
      !plan.captureTargetIdentity ||
      plan.files.length !== 1
    )
      throw new Error("Invalid guarded derivation scope");
    let query = db
      .selectFrom("staged_derivations")
      .select([
        "id",
        "phase",
        "copy_plan_id",
        "placement_plan_id",
        "stage_path",
        "target_path",
        "intent",
        "placement_plan",
      ])
      .where("id", "=", id)
      .where("active_source_file_asset_id", "is not", null);
    for (const [column, maximum] of [
      ["id", 256],
      ["copy_plan_id", 256],
      ["placement_plan_id", 256],
      ["stage_path", 8192],
      ["target_path", 8192],
      ["intent", 64_000],
      ["placement_plan", 64_000],
    ] as const) {
      const ref = sql.ref(column);
      query = query.where(
        isPostgresDb(db)
          ? sql<number>`coalesce(octet_length(${ref}), 0)`
          : sql<number>`coalesce(length(cast(${ref} as blob)), 0)`,
        "<=",
        maximum
      );
    }
    const row = await query.executeTakeFirst();
    if (!row) throw new Error("Missing current derivation");
    const file = plan.files[0]!;
    if (
      row.phase === "copying" &&
      row.copy_plan_id === plan.id &&
      file.strategy === "copy" &&
      plan.preserveSource &&
      file.targetPath === row.stage_path &&
      JSON.stringify((JSON.parse(row.intent) as { copyPlan?: unknown }).copyPlan) ===
        JSON.stringify(plan)
    )
      return id;
    if (
      row.phase === "placing" &&
      row.placement_plan_id === plan.id &&
      file.strategy === "move" &&
      !plan.preserveSource &&
      file.sourcePath === row.stage_path &&
      file.targetPath === row.target_path &&
      row.placement_plan === JSON.stringify(plan)
    )
      return id;
    throw new Error("Derivation plan no longer matches its immutable scope");
  }

  async #runStep(
    plan: ImportPlan,
    step: FileOperationsTable,
    artifacts?: Map<string, OwnedArtifact>
  ): Promise<"done" | "needs_review" | "source_changed"> {
    this.#signal?.throwIfAborted();
    if (artifacts && !this.#freshStepMatches(plan, step)) {
      await this.#markStep(
        step,
        "needs_review",
        "FRESH_JOURNAL_SCOPE_CHANGED: operation differs from frozen plan"
      );
      return "needs_review";
    }
    const expected = JSON.parse(step.expected) as StepExpectation;
    if (!(await this.#markStep(step, "in_progress", undefined, undefined, plan)))
      return "needs_review";
    this.#signal?.throwIfAborted();

    // Preserve native-verified placement evidence even if cancellation stops subsequent hashing.
    // The journal owner guard still admits this write; cancellation cannot authorize a stale owner.
    const recordPlacement = async (identity: SourceObjectIdentity, sha256: string) => {
      if (!plan.captureTargetIdentity) return;
      if (identity.type !== "file" || !/^[a-f0-9]{64}$/.test(sha256))
        throw new Error("Placed target receipt requires a verified regular-file digest");
      const targetReceipt: TargetReceipt = { ...identity, type: "file", sha256 };
      await this.#journalWrite(step.plan_id, async (db) => {
        await db
          .updateTable("file_operations")
          .set({ expected: JSON.stringify({ ...expected, targetReceipt }) })
          .where("id", "=", step.id)
          .execute();
      });
      expected.targetReceipt = targetReceipt;
    };

    const finish = async (): Promise<"done"> => {
      this.#signal?.throwIfAborted();
      if (artifacts) await this.#assertFreshArtifacts(plan, artifacts);
      let receipt: TargetReceipt | undefined;
      if (plan.captureTargetIdentity && ["hardlink", "reflink", "place"].includes(step.kind)) {
        if (!expected.sourceContentSha256 || !step.target_path) {
          throw new Error("target identity handoff requires a full planned source digest");
        }
        const expectedIdentity =
          artifacts?.get(path.resolve(step.target_path))?.identity ?? expected.targetReceipt;
        // S3 — the placement already bound this exact object to the digest; reuse that proof while
        // its fence is unchanged instead of reading every byte again.
        const proven = await this.#provenEntry(step.target_path, expected.sourceContentSha256);
        const snapshot =
          proven &&
          (!expectedIdentity || sameSourceObject(fenceIdentity(proven.fence), expectedIdentity))
            ? { identity: fenceIdentity(proven.fence), sha256: proven.sha256 }
            : await sourceContentSnapshot(step.target_path, expectedIdentity, this.#signal);
        if (
          snapshot.sha256 !== expected.sourceContentSha256 ||
          (expected.targetReceipt && snapshot.sha256 !== expected.targetReceipt.sha256) ||
          ((step.kind === "hardlink" || expected.placeMode === "rename-source") &&
            (snapshot.identity.deviceId !== expected.sourceDevice ||
              snapshot.identity.inode !== expected.sourceInode))
        ) {
          throw new Error("target identity handoff no longer matches the journaled object");
        }
        receipt = { ...snapshot.identity, type: "file", sha256: snapshot.sha256 };
      }
      await this.#maybeCrash(step.step_index, "after-execute");
      this.#signal?.throwIfAborted();
      const { linkMoveIntent, ...settled } = expected;
      let placementIdentity: PlacementIdentity | null = null;
      if (this.options.capturePlacementIdentity && step.target_path && ["hardlink", "reflink", "place"].includes(step.kind)) {
        // Advisory receipt failure cannot change an otherwise completed import into content failure.
        // No receipt means unknown release provenance for later analysis.
        placementIdentity = await capturePlacementIdentity(step.target_path).catch(() => null);
        if (placementIdentity && receipt && (placementIdentity.deviceId !== receipt.deviceId || placementIdentity.inode !== receipt.inode || placementIdentity.sizeBytes !== receipt.sizeBytes)) placementIdentity = null;
      }
      await this.#markStep(
        step,
        "done",
        undefined,
        placementIdentity ? { ...settled, ...(receipt ? { targetReceipt: receipt } : {}), placementIdentity }
          : receipt ? { ...settled, targetReceipt: receipt } : linkMoveIntent ? settled : undefined
      );
      await this.#maybeCrash(step.step_index, "after-mark");
      return "done";
    };
    const review = async (
      reason: string,
      sourceChanged = false
    ): Promise<"needs_review" | "source_changed"> => {
      await this.#markStep(step, "needs_review", reason);
      return sourceChanged ? "source_changed" : "needs_review";
    };
    const targetGuard = async (
      linkedPartial?: string,
      linkedMove?: LinkedFreshMove
    ): Promise<"needs_review" | null> => {
      this.#signal?.throwIfAborted();
      // P2-2 — never place or unlink for a plan this execution no longer owns.
      if (step.kind === "place" || step.kind === "unlink") await this.#assertLeaseOwned(plan.id);
      let ownedId: string | undefined;
      try {
        ownedId = await this.#stagedDerivationScope(plan);
      } catch {
        await review("STAGED_DERIVATION_SCOPE_CHANGED: no current owned plan");
        return "needs_review";
      }
      const except = ownedId === undefined ? {} : { exceptDerivationId: ownedId };
      const targets = step.target_path ? [step.target_path] : [];
      if (step.kind === "copy" && step.target_path) targets.push(partialPathFor(step.target_path));
      for (const targetPath of targets) {
        const identity = await lstatSourceIdentity(targetPath).catch(() => undefined);
        if (
          await hasProtectedFileClaim(
            this.db,
            {
              path: targetPath,
              ...(identity ? { identity } : {}),
              reviewedMusicRenditionRenamePlanId:
                this.options.reviewedMusicRenditionRenamePlanId === plan.id ? plan.id : undefined,
            },
            except
          )
        ) {
          await review("STAGED_DERIVATION_OWNS_TARGET: retained original or private artifact");
          return "needs_review";
        }
      }
      if (
        step.source_path &&
        (step.kind === "hardlink" ||
          step.kind === "unlink" ||
          (step.kind === "place" && expected.placeMode === "rename-source"))
      ) {
        if (
          await hasProtectedFileClaim(
            this.db,
            {
              path: step.source_path,
              reviewedMusicRenditionRenamePlanId:
                this.options.reviewedMusicRenditionRenamePlanId === step.plan_id
                  ? step.plan_id
                  : undefined,
              ...(expected.sourceDevice && expected.sourceInode
                ? { identity: { deviceId: expected.sourceDevice, inode: expected.sourceInode } }
                : {}),
            },
            ownedId &&
              plan.files[0]?.strategy === "move" &&
              step.source_path === plan.files[0].sourcePath &&
              step.target_path === plan.files[0].targetPath
              ? except
              : {}
          )
        ) {
          await review("STAGED_DERIVATION_OWNS_SOURCE: retained original or private artifact");
          return "needs_review";
        }
      }
      const relocation = this.options.reviewedCrossDeviceMoves?.find(
        (entry) =>
          entry.sourcePath === step.source_path ||
          entry.targetPath === step.target_path ||
          path.dirname(entry.targetPath) === step.target_path
      );
      if (relocation) {
        const refusal = await reviewedRelocationSupport([relocation]);
        if (refusal) {
          await review(refusal);
          return "needs_review";
        }
      }
      if (this.options.verifyTarget && !(await this.options.verifyTarget(step.target_path ?? ""))) {
        await this.#markStep(
          step,
          "needs_review",
          "TARGET_CONTAINMENT_CHANGED: reviewed target root or parent path changed"
        );
        return "needs_review";
      }
      if (artifacts) {
        try {
          await this.#assertFreshArtifacts(plan, artifacts, false, linkedPartial, linkedMove);
        } catch {
          this.#signal?.throwIfAborted();
          await review("FRESH_ARTIFACT_CHANGED: unowned or changed import output");
          return "needs_review";
        }
      }
      this.#signal?.throwIfAborted();
      return null;
    };

    const initialTargetConflict = await targetGuard();
    if (initialTargetConflict) return initialTargetConflict;

    switch (step.kind) {
      case "mkdir": {
        const targetConflict = await targetGuard();
        if (targetConflict) return targetConflict;
        const directoryContainment =
          this.options.directoryContainment ??
          this.options.reviewedCrossDeviceMoves?.find(
            (file) => path.dirname(file.targetPath) === step.target_path
          )?.targetContainment;
        if (directoryContainment) {
          if (step.target_path !== path.dirname(directoryContainment.targetPath))
            return review("REVIEWED_DIRECTORY_SCOPE_CHANGED: mkdir differs from reviewed target");
          try {
            await ensureReviewedTargetDirectory(
              directoryContainment,
              async () => {
                if (await targetGuard()) throw new Error("Directory creation authority changed");
                const capability = await this.options.authorizeWrite();
                if (!capability) throw new Error("Directory creation is disabled");
                assertCapability(capability, "FILESYSTEM_WRITE", "import.mkdir-reviewed");
              },
              this.#signal
            );
          } catch {
            this.#signal?.throwIfAborted();
            return review(
              "REVIEWED_DIRECTORY_CHANGED: root, parent or authority cannot be verified"
            );
          }
          return finish();
        }
        await fsp.mkdir(step.target_path!, { recursive: true });
        return finish();
      }

      case "hardlink": {
        const target = await fsp.stat(step.target_path!, { bigint: true }).catch(() => null);
        if (target) {
          const source = await fsp.stat(step.source_path!, { bigint: true }).catch(() => null);
          // R2.3 — the same physical file is (device, inode), NOT inode alone: inode numbers are only
          // unique WITHIN a filesystem, so two files on different devices can share an inode number.
          // Compare both, so a coincidental inode collision across devices is never mistaken for an
          // existing hardlink (which would leave the target pointing at an unrelated file).
          if (source && source.dev === target.dev && source.ino === target.ino) {
            if (
              expected.sourceContentSha256 &&
              !(await this.#verifies(step.target_path!, expected))
            ) {
              return review(
                "existing hardlink no longer matches the reviewed full source-content digest",
                true
              );
            }
            return finish(); // already linked (idempotent)
          }
          return review("target exists and is not a link to the source");
        }
        const hlReplaced = await this.#sourceReplaced(step.source_path!, expected);
        if (hlReplaced) return review(`SOURCE_REPLACED: ${hlReplaced}`, true);
        const targetConflict = await targetGuard();
        if (targetConflict) return targetConflict;
        const sourceIdentity = artifacts ? await lstatSourceIdentity(step.source_path!) : undefined;
        if (!(await directPlacementMountsMatch(step.source_path!, await existingAncestor(path.dirname(step.target_path!)),
          expected.sourceDevice && expected.sourceInode ? { deviceId: expected.sourceDevice, inode: expected.sourceInode } : undefined)))
          return review("PLACEMENT_MOUNT_BOUNDARY_CHANGED: direct source placement is not proven");
        await hardlink(step.source_path!, step.target_path!);
        await fsyncDirectory(path.dirname(step.target_path!)); // S5
        if (artifacts && sourceIdentity) {
          await this.#recordFreshArtifact(
            step.target_path!,
            {
              ...sourceIdentity,
              ...(sourceIdentity.linkCount === undefined
                ? {}
                : { linkCount: sourceIdentity.linkCount + 1 }),
            },
            expected.sourceContentSha256!,
            artifacts
          );
        }
        if (expected.sourceContentSha256 && !(await this.#verifies(step.target_path!, expected))) {
          // Remove only the directory entry we just created. If another actor replaced the target
          // during verification, leave that unrelated object alone and require operator review.
          const [sourceAfter, targetAfter] = await Promise.all([
            fsp.stat(step.source_path!, { bigint: true }).catch(() => null),
            fsp.stat(step.target_path!, { bigint: true }).catch(() => null),
          ]);
          if (
            !artifacts &&
            sourceAfter &&
            targetAfter &&
            sourceAfter.dev === targetAfter.dev &&
            sourceAfter.ino === targetAfter.ino
          ) {
            if (!(await targetGuard())) await fsp.unlink(step.target_path!).catch(() => undefined);
          }
          return review(
            "new hardlink did not preserve the reviewed full source-content digest",
            true
          );
        }
        return finish();
      }

      case "reflink": {
        const exists = await fsp.stat(step.target_path!).catch(() => null);
        if (exists) {
          if (await this.#verifies(step.target_path!, expected)) return finish();
          return review("target exists but does not match the source");
        }
        const rlReplaced = await this.#sourceReplaced(step.source_path!, expected);
        if (rlReplaced) return review(`SOURCE_REPLACED: ${rlReplaced}`, true);
        const targetConflict = await targetGuard();
        if (targetConflict) return targetConflict;
        let cloned: SourceObjectIdentity | void;
        try {
          cloned = await reflink(step.source_path!, step.target_path!, !!artifacts, this.#signal);
        } catch (error) {
          if (error instanceof PlacementTargetOccupiedError) {
            return review("target became occupied before exclusive reflink placement");
          }
          throw error;
        }
        if (artifacts) {
          if (!cloned) throw new Error("Fresh reflink has no exclusive-descriptor identity");
          await this.#recordFreshArtifact(
            step.target_path!,
            cloned,
            expected.sourceContentSha256!,
            artifacts
          );
        }
        await fsyncDirectory(path.dirname(step.target_path!)); // S5
        const chmodConflict = await targetGuard();
        if (chmodConflict) return chmodConflict;
        await this.#applyMode(plan, step.target_path!);
        return finish();
      }

      case "copy": {
        const relocation = this.options.reviewedCrossDeviceMoves?.find(
          (file) => file.sourcePath === step.source_path && file.targetPath === step.target_path
        );
        const partial = partialPathFor(step.target_path!);
        const target = await fsp.stat(step.target_path!).catch(() => null);
        if (
          relocation &&
          target &&
          !(await this.#ownedReviewedCopyTarget(plan.id, step.target_path!, expected))
        )
          return review("REVIEWED_COPY_TARGET_OCCUPIED");
        if (
          target &&
          (await this.#verifies(
            step.target_path!,
            expected,
            (await this.#copyReceiptFor(plan, step.target_path!))?.sha256
          ))
        ) {
          // a later place already happened (crash between place-execute and copy-mark is
          // impossible, but a fully verified target always means this step's work is done)
          return finish();
        }
        const cpReplaced = await this.#sourceReplaced(step.source_path!, expected);
        if (cpReplaced) return review(`SOURCE_REPLACED: ${cpReplaced}`, true);
        // unknown-completeness partial from a crash: delete and redo — never trust it
        const cleanupConflict = await targetGuard();
        if (cleanupConflict) return cleanupConflict;
        if (!artifacts) {
          if (relocation) {
            const cleanup = await this.#discardReviewedPartial(plan, step.target_path!, relocation);
            if (cleanup) return review(cleanup);
          } else await fsp.rm(partial, { force: true });
        }
        const targetConflict = await targetGuard();
        if (targetConflict) return targetConflict;
        let copyContainmentChanged = false;
        let created: SourceObjectIdentity | undefined;
        let partialRecordId: string | undefined;
        try {
          await copyToPartial(step.source_path!, step.target_path!, {
            cleanupExisting: false,
            ...(relocation
              ? { preserveMetadata: true, targetContainment: relocation.targetContainment }
              : {}),
            ...(this.options.freshCopyContainment
              ? { targetContainment: this.options.freshCopyContainment }
              : {}),
            ...(this.#signal ? { signal: this.#signal } : {}),
            ...(artifacts ? { retainCreatedHandle: !!this.options.onFreshArtifactCreated } : {}),
            // S4 - the partial's exact identity is durable before any byte is copied, so an
            // interrupted execution's partial can be found and removed by identity, never by name.
            onCreated: async (identity: SourceObjectIdentity, handle: FileHandle) => {
              if (artifacts) {
                created = identity;
                await this.options.onFreshArtifactCreated?.({
                  planId: plan.id,
                  stepIndex: step.step_index,
                  sourcePath: step.source_path!,
                  path: partial,
                  identity,
                  handle,
                });
              }
              try {
                partialRecordId = await this.#recordPartialCreated(
                  plan.id,
                  step.step_index,
                  partial,
                  identity
                );
              } catch (error) {
                // P3-3 — an unrecorded partial could never be found by the sweep: remove it now
                // unless an external owner already took durable ownership of its descriptor.
                if (!this.options.onFreshArtifactCreated) {
                  const current = await lstatSourceIdentity(partial).catch(() => null);
                  if (
                    current?.type === "file" &&
                    current.deviceId === identity.deviceId &&
                    current.inode === identity.inode
                  )
                    await fsp.unlink(partial).catch(() => undefined);
                }
                throw error;
              }
            },
            // S6 - the streamed digest of exactly the copied bytes.
            onComplete: async (receipt: CopyReceipt) => {
              this.#copyReceipts.set(path.resolve(step.target_path!), receipt);
              if (partialRecordId) await this.#recordCopyReceipt(partialRecordId, receipt);
            },
            beforeOpen: async () => {
              const conflict = await targetGuard();
              if (conflict) {
                copyContainmentChanged = true;
                throw new Error("TARGET_CONTAINMENT_CHANGED");
              }
            },
          });
        } catch (error) {
          if (copyContainmentChanged) return "needs_review";
          throw error;
        }
        if (artifacts) {
          if (!created) throw new Error("Fresh copy has no exclusive-open identity");
          await this.#recordFreshArtifact(
            partial,
            { ...created, sizeBytes: expected.sizeBytes },
            expected.sourceContentSha256!,
            artifacts
          );
        }
        return finish();
      }

      case "verify": {
        const verifyPath = step.target_path!;
        const isPartialVerify = verifyPath.endsWith(".mediarr-partial");
        const finalPath = isPartialVerify ? partialToFinal(verifyPath) : verifyPath;
        // S6 - a copy that will be followed by unlinking its source must read back to the digest
        // the copy streamed (a full read-back, not a head/tail sample).
        const copyDigest = (await this.#copyReceiptFor(plan, finalPath))?.sha256;
        const exists = await fsp.stat(verifyPath).catch(() => null);
        if (!exists) {
          if (isPartialVerify && (await this.#verifies(finalPath, expected, copyDigest))) {
            return finish(); // partial already placed and target verifies
          }
          return review(`expected file missing: ${verifyPath}`);
        }
        if (await this.#verifies(verifyPath, expected, copyDigest)) return finish();
        if (isPartialVerify && !artifacts) {
          // corrupt copy: retryable — reset the copy+verify pair (bounded)
          if (step.attempt <= (this.options.maxVerifyRetries ?? 2)) {
            const targetConflict = await targetGuard();
            if (targetConflict) return targetConflict;
            const relocation = this.options.reviewedCrossDeviceMoves?.find(
              (file) => file.targetPath === finalPath
            );
            if (relocation) {
              const cleanup = await this.#discardReviewedPartial(plan, finalPath, relocation);
              if (cleanup) return review(cleanup);
            } else await fsp.rm(verifyPath, { force: true });
            await this.#resetStepPair(step);
            throw new RetryStepError();
          }
        }
        return review(`verification failed for ${verifyPath}`);
      }

      case "place": {
        const target = await fsp.stat(step.target_path!).catch(() => null);
        const reviewedRelocation = this.options.reviewedCrossDeviceMoves?.some(
          (file) => file.sourcePath === step.source_path && file.targetPath === step.target_path
        );
        if (
          reviewedRelocation &&
          target &&
          !(await this.#ownedReviewedCopyTarget(plan.id, step.target_path!, expected))
        )
          return review("REVIEWED_COPY_TARGET_OCCUPIED");
        if (target && (await this.#verifies(step.target_path!, expected))) {
          // A crash between placePartial's link(2) and unlink leaves the partial NAME on the
          // placed object; drop it only when it is provably that same (dev, ino).
          const partialLeft = await this.#dropPlacedPartialName(step.target_path!);
          if (partialLeft) return review(partialLeft);
          if (expected.placeMode === "rename-source" && expected.linkMoveIntent) {
            // S7 — a crash between the fallback's link(2) and unlink(2): finish by removing the
            // source NAME only while it, the target and the journaled intent are one (dev, ino).
            const unfinished = await this.#finishLinkedMove(step, expected, targetGuard);
            if (unfinished) return unfinished;
          }
          return finish(); // idempotent: already placed
        }
        if (expected.placeMode === "rename-source" && step.source_path) {
          const source = await fsp.stat(step.source_path).catch(() => null);
          if (source) {
            // V3-H8 pre-op fence: the source must still be the SAME OBJECT that was planned — the
            // recorded (dev, ino, type, size). A same-path-different-inode replacement is refused even
            // if bytes match. The size+content verify below additionally guards legacy plans.
            const mvReplaced = await this.#sourceReplaced(step.source_path, expected);
            if (mvReplaced) return review(`SOURCE_REPLACED: ${mvReplaced}`, true);
            if (!(await this.#verifies(step.source_path, expected))) {
              return review(
                "source identity drifted since planning (size/content mismatch) — refusing move",
                true
              );
            }
            const targetConflict = await targetGuard();
            if (targetConflict) return targetConflict;
            if (!expected.sourceDevice || !expected.sourceInode || !expected.sourceType) {
              return review("source identity missing at same-device move boundary", true);
            }
            const expectedSource = {
              deviceId: expected.sourceDevice,
              inode: expected.sourceInode,
              type: expected.sourceType,
              sizeBytes: expected.sizeBytes,
              ...(expected.sourceLinkCount === undefined
                ? {}
                : { linkCount: expected.sourceLinkCount }),
            };
            const linkedProof =
              artifacts && expected.sourceContentSha256
                ? await sourceContentSnapshot(step.source_path, expectedSource, this.#signal)
                : undefined;
            const linkedMove: LinkedFreshMove | undefined = linkedProof
              ? {
                  sourcePath: step.source_path,
                  targetPath: step.target_path!,
                  proof: {
                    sha256: linkedProof.sha256,
                    fence: {
                      ...linkedProof.identity,
                      linkCount: linkedProof.identity.linkCount ?? 1,
                      mtimeNs: linkedProof.mtimeNs,
                    },
                  },
                }
              : undefined;
            if (!(await directPlacementMountsMatch(step.source_path!, await existingAncestor(path.dirname(step.target_path!)),
              expected.sourceDevice && expected.sourceInode ? { deviceId: expected.sourceDevice, inode: expected.sourceInode } : undefined)))
              return review("PLACEMENT_MOUNT_BOUNDARY_CHANGED: direct source placement is not proven");
            try {
              const moved = await verifiedMove(step.source_path, step.target_path!, {
                ...(artifacts && this.options.afterFreshSourceRetired
                  ? { afterSourceRetired: this.options.afterFreshSourceRetired }
                  : {}),
                expectedSource,
                ...(this.#signal ? { signal: this.#signal } : {}),
                ...(this.options.anchorMoveParents || artifacts ? { anchorParents: true } : {}),
                ...(expected.sourceContentSha256
                  ? { expectedSourceSha256: expected.sourceContentSha256 }
                  : {}),
                requireSameDevice: true,
                ...(expected.sourceContentSha256 &&
                this.#proven.get(path.resolve(step.source_path))?.sha256 ===
                  expected.sourceContentSha256
                  ? { sourceProof: this.#proven.get(path.resolve(step.source_path))! }
                  : {}),
                ...(expected.sourceContentSha256
                  ? {
                      onPlaced: (fence: ContentFence) =>
                        this.#remember(step.target_path!, fence, expected.sourceContentSha256!),
                    }
                  : {}),
                beforeRename: async () => {
                  await this.options.beforeMoveRename?.(step.source_path!, step.target_path!);
                  if (await targetGuard())
                    throw new ImportBoundaryReviewError("TARGET_CONTAINMENT_CHANGED");
                  const changed = await this.#sourceReplaced(step.source_path!, expected);
                  if (changed) throw new Error(changed);
                },
                ...(artifacts
                  ? {
                      beforeSourceUnlink: async () => {
                        await this.options.beforeMoveRename?.(step.source_path!, step.target_path!);
                        if (
                          !linkedMove ||
                          linkedMove.proof.sha256 !== expected.sourceContentSha256 ||
                          (await targetGuard(undefined, linkedMove))
                        )
                          throw new ImportBoundaryReviewError("FRESH_ARTIFACT_CHANGED");
                        const changed = await this.#sourceReplaced(step.source_path!, {
                          ...expected,
                          sourceLinkCount: linkedMove.proof.fence.linkCount + 1,
                        });
                        if (changed) throw new ImportBoundaryReviewError("FRESH_ARTIFACT_CHANGED");
                      },
                    }
                  : {}),
                // S7 — write-ahead journal evidence before the link fallback creates the target.
                onLinkedMoveIntent: async (intent: LinkedMoveIntent) => {
                  if (await targetGuard())
                    throw new ImportBoundaryReviewError("TARGET_CONTAINMENT_CHANGED");
                  const linkMoveIntent: LinkedMoveIntent = {
                    sourcePath: step.source_path!,
                    targetPath: step.target_path!,
                    deviceId: intent.deviceId,
                    inode: intent.inode,
                    // P3-3 — the link count the retire proof expects, journaled with the intent
                    ...(intent.linkCount === undefined ? {} : { linkCount: intent.linkCount }),
                  };
                  if (
                    intent.deviceId !== expectedSource.deviceId ||
                    intent.inode !== expectedSource.inode
                  )
                    throw new MoveSourceChangedAtRenameError(step.source_path!);
                  await this.#journalWrite(step.plan_id, async (db) => {
                    await db
                      .updateTable("file_operations")
                      .set({ expected: JSON.stringify({ ...expected, linkMoveIntent }) })
                      .where("id", "=", step.id)
                      .execute();
                  });
                  expected.linkMoveIntent = linkMoveIntent;
                },
              });
              await recordPlacement(moved, expected.sourceContentSha256!);
              if (artifacts)
                await this.#recordFreshArtifact(
                  step.target_path!,
                  moved,
                  expected.sourceContentSha256!,
                  artifacts
                );
            } catch (error) {
              if (error instanceof SimulatedCrashError) throw error;
              if (!(error instanceof LinkedMoveIncompleteError))
                await this.#clearLinkMoveIntent(step, expected);
              this.#signal?.throwIfAborted();
              if (error instanceof LinkedMoveIncompleteError)
                return review(`LINKED_MOVE_INCOMPLETE: ${error.message}`);
              if (error instanceof LinkFallbackCrossDeviceError) return review(error.message);
              // P3-4 — the link picked up a swapped source: a source replacement, not an occupant.
              if (error instanceof LinkedSourceReplacedError) return review(error.message, true);
              const [sourceNow, targetNow] = await Promise.all([
                lstatSourceIdentity(step.source_path).catch(() => null),
                fsp.lstat(step.target_path!).catch(() => null),
              ]);
              if (targetNow) {
                return review("move target became occupied before atomic no-replace placement");
              }
              if (
                error instanceof MoveSourceChangedAtRenameError ||
                !sourceNow ||
                !sameSourceObject(sourceNow, expectedSource)
              ) {
                return review("SOURCE_REPLACED: move source changed at atomic placement", true);
              }
              throw error;
            }
            const chmodConflict = await targetGuard();
            if (chmodConflict) return chmodConflict;
            await this.#applyMode(plan, step.target_path!);
            return finish();
          }
          if (target) return review("source gone and target does not verify");
          return review("neither source nor target present for move");
        }
        const partial = await fsp.stat(partialPathFor(step.target_path!)).catch(() => null);
        if (partial) {
          // S1 — an occupant that appeared after planning (collision detection runs only at plan
          // time) is never replaced: it becomes review work and stays untouched.
          if (target) {
            return review(
              "target exists and does not match the reviewed source — refusing to replace it"
            );
          }
          const targetConflict = await targetGuard();
          if (targetConflict) return targetConflict;
          const relocation = this.options.reviewedCrossDeviceMoves?.find(
            (file) => file.sourcePath === step.source_path && file.targetPath === step.target_path
          );
          if (artifacts || relocation) {
            const partialPath = partialPathFor(step.target_path!);
            const partialProof = await this.#provenEntry(partialPath, expected.sourceContentSha256);
            const owned =
              artifacts?.get(path.resolve(partialPath)) ??
              (relocation && partialProof
                ? { identity: fenceIdentity(partialProof.fence), sha256: partialProof.sha256 }
                : undefined);
            if (!owned) return review("Fresh placement requires this execution's verified partial");
            let moved: SourceObjectIdentity;
            try {
              moved = await verifiedMove(partialPath, step.target_path!, {
                ...(artifacts && this.options.afterFreshSourceRetired
                  ? { afterSourceRetired: this.options.afterFreshSourceRetired }
                  : {}),
                expectedSource: owned.identity,
                expectedSourceSha256: owned.sha256,
                anchorParents: true,
                requireSameDevice: true,
                onPlaced: (fence: ContentFence) =>
                  this.#remember(step.target_path!, fence, owned.sha256),
                ...(this.#signal ? { signal: this.#signal } : {}),
                beforeRename: async () => {
                  await this.options.beforeMoveRename?.(partialPath, step.target_path!);
                  if (await targetGuard())
                    throw new ImportBoundaryReviewError("FRESH_ARTIFACT_CHANGED");
                },
                beforeSourceUnlink: async () => {
                  await this.options.beforeMoveRename?.(partialPath, step.target_path!);
                  if (await targetGuard(partialPath))
                    throw new ImportBoundaryReviewError("FRESH_ARTIFACT_CHANGED");
                },
                // S7 — the partial's identity is journaled (import_partial_artifacts) before any
                // byte was written; a half-done link leaves partial + target on that one object,
                // which resume (#dropPlacedPartialName) and the interrupted-import sweep settle.
                onLinkedMoveIntent: async (linked: LinkedMoveIntent) => {
                  if (
                    linked.deviceId !== owned.identity.deviceId ||
                    linked.inode !== owned.identity.inode
                  )
                    throw new ImportBoundaryReviewError("FRESH_ARTIFACT_CHANGED");
                },
              });
            } catch (error) {
              if (error instanceof SimulatedCrashError) throw error;
              this.#signal?.throwIfAborted();
              if (error instanceof LinkedMoveIncompleteError)
                return review(`LINKED_MOVE_INCOMPLETE: ${error.message}`);
              if (
                !(error instanceof ImportBoundaryReviewError) &&
                !(error instanceof MoveSourceChangedAtRenameError) &&
                (await fsp.lstat(step.target_path!).catch(() => null))
              ) {
                return review("move target became occupied before atomic no-replace placement");
              }
              throw error;
            }
            await recordPlacement(moved, owned.sha256);
            artifacts?.delete(path.resolve(partialPath));
            if (artifacts)
              await this.#recordFreshArtifact(step.target_path!, moved, owned.sha256, artifacts);
          } else {
            const partialProof = await this.#provenEntry(partialPathFor(step.target_path!));
            try {
              await placePartial(step.target_path!);
            } catch (error) {
              if (error instanceof PlacementTargetOccupiedError) {
                return review("target became occupied before atomic no-replace placement");
              }
              throw error;
            }
            // The placed name refers to the read-back partial object: carry its proof over.
            const placed = await lstatFence(step.target_path!).catch(() => null);
            if (partialProof && placed && sameFence(partialProof.fence, placed))
              this.#remember(step.target_path!, placed, partialProof.sha256);
          }
          const chmodConflict = await targetGuard();
          if (chmodConflict) return chmodConflict;
          await this.#applyMode(plan, step.target_path!);
          return finish();
        }
        return review("nothing to place: no verified partial and no matching target");
      }

      case "unlink": {
        const relocation = this.options.reviewedCrossDeviceMoves?.find(
          (file) => file.sourcePath === step.source_path && file.targetPath === step.target_path
        );
        // NEVER unlink a seeding-relevant source: plans with preserveSource generate no unlink.
        const copy = await this.#copyReceiptFor(plan, step.target_path!);
        const target = await fsp.stat(step.target_path!).catch(() => null);
        // S6 - the placed copy must match the digest streamed while copying, by a full read-back
        // (reused from the verify step only while the placed object's fence is unchanged).
        if (!target || !(await this.#verifies(step.target_path!, expected, copy?.sha256))) {
          return review("refusing to unlink source: target missing or unverified");
        }
        if (relocation) {
          if (
            !copy ||
            copy.sha256 !== expected.sourceContentSha256 ||
            expected.sourceLinkCount !== 1
          )
            return review("CROSS_DEVICE_COPY_RECEIPT_MISSING");
          const destination = await sourceContentSnapshot(
            step.target_path!,
            undefined,
            this.#signal
          );
          if (!(await this.#ownedReviewedCopyTarget(plan.id, step.target_path!, expected)))
            return review("REVIEWED_COPY_TARGET_CHANGED");
          const placement = await this.db
            .selectFrom("file_operations")
            .select("expected")
            .where("plan_id", "=", plan.id)
            .where("kind", "=", "place")
            .where("target_path", "=", step.target_path!)
            .where("state", "=", "done")
            .executeTakeFirst();
          const placedReceipt = placement
            ? (JSON.parse(placement.expected) as StepExpectation).targetReceipt
            : undefined;
          if (
            !placedReceipt ||
            placedReceipt.inode !== destination.identity.inode ||
            placedReceipt.deviceId !== destination.identity.deviceId ||
            placedReceipt.sha256 !== copy.sha256
          )
            return review("REVIEWED_COPY_PLACEMENT_RECEIPT_CHANGED");
          const intent: CopiedSourceRetirement = {
            ...relocation,
            source: fenceIdentity(copy.source),
            target: destination.identity,
            sha256: copy.sha256,
            token: copiedSourceRetirementToken(plan.id, step.source_path!, step.target_path!),
          };
          if (
            expected.copiedSourceRetirement &&
            JSON.stringify(expected.copiedSourceRetirement) !== JSON.stringify(intent)
          )
            return review("CROSS_DEVICE_RETIREMENT_INTENT_CHANGED");
          expected.copiedSourceRetirement = intent;
          await this.#journalWrite(step.plan_id, async (db) => {
            await db
              .updateTable("file_operations")
              .set({ expected: JSON.stringify(expected) })
              .where("id", "=", step.id)
              .execute();
          });
          const conflict = await targetGuard();
          if (conflict) return conflict;
          const result = await retireCopiedSource(intent);
          if (!["done", "gone", "done-durability-unconfirmed"].includes(result))
            return review(`CROSS_DEVICE_RETIREMENT: ${result}`);
          return finish();
        }
        const source = await fsp.stat(step.source_path!).catch(() => null);
        if (source) {
          // V3-H8: destructive source cleanup fences on object identity — if the source path now
          // resolves to a DIFFERENT inode/type than planned, refuse rather than delete an unrelated file.
          const ulReplaced = await this.#sourceReplaced(step.source_path!, expected);
          if (ulReplaced) return review(`SOURCE_REPLACED: ${ulReplaced}`, true);
          if (copy) {
            const current = await lstatFence(step.source_path!).catch(() => null);
            if (!current || !sameFence(current, copy.source))
              return review("SOURCE_REPLACED: source changed after it was copied", true);
            // P2-1 — the source is destroyed next: one complete re-read. A same-inode, same-size
            // rewrite with a restored mtime (a tagger preserving timestamps) passes every fence.
            const sourceBytes = await sourceContentSnapshot(
              step.source_path!,
              fenceIdentity(current),
              this.#signal
            ).catch(() => null);
            this.#signal?.throwIfAborted();
            if (!sourceBytes || sourceBytes.sha256 !== copy.sha256)
              return review("SOURCE_REPLACED: source bytes differ from the copied bytes", true);
          } else {
            // A journal without a streamed copy digest (interrupted under an older build): the
            // complete source and placed bytes must match before the source is destroyed.
            const [sourceBytes, targetBytes] = await Promise.all([
              sourceContentSnapshot(step.source_path!, undefined, this.#signal).catch(() => null),
              sourceContentSnapshot(step.target_path!, undefined, this.#signal).catch(() => null),
            ]);
            if (!sourceBytes || !targetBytes || sourceBytes.sha256 !== targetBytes.sha256)
              return review("refusing to unlink source: placed copy does not match source bytes");
          }
          const targetConflict = await targetGuard();
          if (targetConflict) return targetConflict;
          await fsp.unlink(step.source_path!);
          await fsyncDirectory(path.dirname(step.source_path!)); // S5
        }
        return finish(); // source already gone = idempotent success
      }

      case "recycle":
        return review("recycle steps are not generated by import plans yet");
    }
  }

  async #recordFreshArtifact(
    filePath: string,
    identity: SourceObjectIdentity,
    sha256: string,
    artifacts: Map<string, OwnedArtifact>
  ): Promise<void> {
    // S3 — a native digest-bound placement already proved these bytes for this exact fence.
    const proven = await this.#provenEntry(filePath, sha256);
    if (proven && sameSourceObject(fenceIdentity(proven.fence), identity)) {
      artifacts.set(path.resolve(filePath), {
        identity: fenceIdentity(proven.fence),
        sha256,
        fence: proven.fence,
      });
      return;
    }
    const snapshot = await sourceContentSnapshot(filePath, identity, this.#signal);
    if (snapshot.sha256 !== sha256)
      throw new Error("Fresh artifact bytes do not match the reviewed source");
    const fence: ContentFence = {
      ...snapshot.identity,
      linkCount: snapshot.identity.linkCount ?? 1,
      mtimeNs: snapshot.mtimeNs,
    };
    this.#remember(filePath, fence, sha256);
    artifacts.set(path.resolve(filePath), { identity: snapshot.identity, sha256, fence });
  }

  /**
   * Every import output must be owned by this execution. Guard-time checks fence each owned
   * artifact by its identity tuple (S3); the completion check (`full`) re-reads every byte.
   */
  async #assertFreshArtifacts(
    plan: ImportPlan,
    artifacts: Map<string, OwnedArtifact>,
    full = false,
    linkedPartial?: string,
    linkedMove?: LinkedFreshMove
  ): Promise<void> {
    this.#signal?.throwIfAborted();
    // The no-replace fallback has linked our partial at its planned final name, but has not
    // retired the partial yet. Accept only those two names of the original exclusive object.
    // This is a transient expectation, never an adoption or a mutation of the ownership map.
    const linkedFile = linkedPartial
      ? plan.files.find((file) => partialPathFor(file.targetPath) === linkedPartial)
      : undefined;
    const linkedOwner = linkedPartial ? artifacts.get(path.resolve(linkedPartial)) : undefined;
    if (linkedPartial && (!linkedFile || !linkedOwner || linkedOwner.identity.linkCount !== 1))
      throw new Error("Linked placement lacks its exclusive execution-owned partial");
    let movedOwner: OwnedArtifact | undefined;
    if (linkedMove) {
      const file = plan.files.find(
        (file) =>
          file.sourcePath === linkedMove.sourcePath &&
          file.targetPath === linkedMove.targetPath &&
          file.strategy === "move" &&
          !isCopiedMove(file)
      );
      if (
        !file ||
        linkedMove.proof.sha256 !== file.sourceContentSha256 ||
        linkedMove.proof.fence.linkCount !== 1
      )
        throw new Error("Linked move lacks its reviewed exclusive source");
      const fence = { ...linkedMove.proof.fence, linkCount: 2 };
      const snapshot = await sourceContentSnapshot(
        linkedMove.sourcePath,
        fenceIdentity(fence),
        this.#signal
      );
      if (snapshot.sha256 !== linkedMove.proof.sha256 || snapshot.mtimeNs !== fence.mtimeNs)
        throw new Error("Linked move source changed");
      movedOwner = { identity: fenceIdentity(fence), fence, sha256: snapshot.sha256 };
    }
    for (const file of plan.files)
      for (const candidate of [file.targetPath, partialPathFor(file.targetPath)]) {
        const owned: OwnedArtifact | undefined =
          file === linkedFile && linkedOwner
            ? {
                ...linkedOwner,
                identity: { ...linkedOwner.identity, linkCount: 2 },
                ...(linkedOwner.fence ? { fence: { ...linkedOwner.fence, linkCount: 2 } } : {}),
              }
            : candidate === linkedMove?.targetPath && movedOwner
              ? movedOwner
              : artifacts.get(path.resolve(candidate));
        let exists: SourceObjectIdentity | null;
        try {
          exists = await lstatSourceIdentity(candidate);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          exists = null;
        }
        if (!exists && !owned) continue;
        if (!exists || !owned || !sameSourceObject(exists, owned.identity))
          throw new Error("Import output is not owned by this execution");
        if (!full && owned.fence) {
          const fence = await lstatFence(candidate).catch(() => null);
          if (fence && sameFence(fence, owned.fence)) continue;
        }
        if (
          (await sourceContentSnapshot(candidate, owned.identity, this.#signal)).sha256 !==
          owned.sha256
        )
          throw new Error("Import output bytes changed");
      }
    this.#signal?.throwIfAborted();
  }

  /**
   * V4-J1 — decides whether a plan must be REFUSED as a legacy/unprovable journal row. Returns a human
   * reason to refuse (→ INVALIDATED_REPLAN_REQUIRED), or null when the plan is safe to execute.
   * NEVER guesses a missing op_count or source inode.
   */
  async #legacyPlanRefusal(planRow: {
    id: string;
    op_count: number | null;
  }): Promise<string | null> {
    // completeness unprovable: op_count records the COMPLETE step count; without it a partial plan
    // (a crash mid-materialization in a pre-0030 build) is indistinguishable from a complete one.
    if (planRow.op_count == null) {
      return "op_count missing — legacy plan predates atomic materialization; completeness is unprovable";
    }
    // source identity unprovable: a source-consuming op with no captured (dev, inode, type) cannot be
    // fenced against a same-path-different-object replacement.
    const steps = await this.db
      .selectFrom("file_operations")
      .select(["kind", "expected", "source_path"])
      .where("plan_id", "=", planRow.id)
      .execute();
    for (const step of steps) {
      if (!SOURCE_CONSUMING_KINDS.has(step.kind) || step.source_path == null) continue;
      const expected = JSON.parse(step.expected) as StepExpectation;
      const consumesSource = step.kind !== "place" || expected.placeMode === "rename-source";
      if (consumesSource && expected.sourceInode === undefined) {
        return `step "${step.kind}" has no captured source identity — legacy plan predates the H8 source-object fence`;
      }
    }
    return null;
  }

  /**
   * S7 — resume of a link(2)+unlink(2) same-device move interrupted after the link: the journal
   * says move-in-progress and both names exist. The source NAME is removed only while the source,
   * the target and the journaled intent are one (dev, ino); a file of any other identity at the
   * source path is never deleted.
   */
  async #finishLinkedMove(
    step: FileOperationsTable,
    expected: StepExpectation,
    targetGuard: () => Promise<"needs_review" | null>
  ): Promise<"needs_review" | null> {
    const intent = expected.linkMoveIntent!;
    if (
      !step.source_path ||
      intent.sourcePath !== step.source_path ||
      intent.targetPath !== step.target_path ||
      intent.deviceId !== expected.sourceDevice ||
      intent.inode !== expected.sourceInode
    ) {
      await this.#markStep(
        step,
        "needs_review",
        "LINKED_MOVE_INTENT_MISMATCH: journaled link move does not match this step's reviewed source"
      );
      return "needs_review";
    }
    const conflict = await targetGuard();
    if (conflict) return conflict;
    this.#signal?.throwIfAborted();
    // P2-1/P2-3 — the retire phase is idempotent and settles every interrupted state by identity:
    // both names (park the source name, prove it, unlink), a name parked by an interrupted retire
    // (the intent-derived private name), or a foreign object at the source path (left untouched).
    const retired = await retireLinkedSource(
      intent,
      intent.linkCount ?? expected.sourceLinkCount ?? 1
    );
    if (retired === "ok" || retired === "source-gone" || retired === "foreign") return null;
    await this.#markStep(step, "needs_review", `LINKED_MOVE_INCOMPLETE: ${retired.review}`);
    return "needs_review";
  }

  /**
   * P3 — a linked move refused before anything was placed (EXDEV, a swapped source, an occupied
   * target): drop its write-ahead intent so a later resume never treats a foreign object at the
   * target as this move's half-done link.
   */
  async #clearLinkMoveIntent(step: FileOperationsTable, expected: StepExpectation): Promise<void> {
    const intent = expected.linkMoveIntent;
    if (!intent) return;
    const placed = await lstatSourceIdentity(intent.targetPath).catch(() => null);
    const parked = await fsp.lstat(linkedMoveParkedPath(intent)).catch(() => null);
    if (parked || (placed && placed.deviceId === intent.deviceId && placed.inode === intent.inode))
      return; // something was placed or parked: the intent is the evidence recovery needs
    const { linkMoveIntent: _cleared, ...rest } = expected;
    void _cleared;
    await this.#journalWrite(step.plan_id, async (db) => {
      await db
        .updateTable("file_operations")
        .set({ expected: JSON.stringify(rest) })
        .where("id", "=", step.id)
        .execute();
    });
    delete expected.linkMoveIntent;
  }

  /** Returns a review reason when the leftover partial name cannot be settled safely. */
  async #dropPlacedPartialName(targetPath: string): Promise<string | null> {
    const partial = partialPathFor(targetPath);
    const [placed, leftover] = await Promise.all([
      lstatSourceIdentity(targetPath).catch(() => null),
      lstatSourceIdentity(partial).catch(() => null),
    ]);
    if (!placed) return null;
    const intent = {
      sourcePath: partial,
      targetPath,
      deviceId: placed.deviceId,
      inode: placed.inode,
    };
    const leftoverName =
      leftover &&
      leftover.type === "file" &&
      placed.deviceId === leftover.deviceId &&
      placed.inode === leftover.inode;
    // A retire interrupted after parking the partial name left the intent-derived private name.
    const parked = await fsp.lstat(linkedMoveParkedPath(intent)).catch(() => null);
    if (!leftoverName && !parked) return null;
    // P2-1/P3 — retire the partial NAME through the park-and-prove phase, never a path unlink.
    // A partial is created exclusively with exactly one name, so the proof expects exactly
    // partial + target (never the current, possibly churned, link count).
    const retired = await retireLinkedSource(intent, 1);
    if (typeof retired === "object") return `PARTIAL_NAME_UNSETTLED: ${retired.review}`;
    return null;
  }

  /**
   * Size + content verification. With a reviewed digest or a streamed copy digest (S6) the check
   * is a complete-byte comparison, reused (S3) while the object's fence is unchanged within this
   * execution; otherwise the legacy head/tail fingerprint applies (copies that keep their source).
   */
  async #verifies(
    filePath: string,
    expected: StepExpectation,
    copyDigest?: string
  ): Promise<boolean> {
    this.#signal?.throwIfAborted();
    try {
      const identity = await statIdentity(filePath);
      this.#signal?.throwIfAborted();
      if (identity.sizeBytes !== expected.sizeBytes) return false;
      if (expected.targetReceipt && expected.targetReceipt.sha256 !== expected.sourceContentSha256)
        return false;
      if (
        expected.sourceContentSha256 &&
        copyDigest !== undefined &&
        copyDigest !== expected.sourceContentSha256
      )
        return false;
      const digest = expected.sourceContentSha256 ?? copyDigest;
      if (digest) {
        const proven = await this.#provenEntry(filePath, digest);
        if (
          proven &&
          (!expected.targetReceipt ||
            sameSourceObject(fenceIdentity(proven.fence), {
              ...expected.targetReceipt,
              type: "file",
            }))
        )
          return true;
        const snapshot = await sourceContentSnapshot(
          filePath,
          expected.targetReceipt,
          this.#signal
        );
        if (snapshot.sha256 !== digest) return false;
        this.#remember(
          filePath,
          {
            ...snapshot.identity,
            linkCount: snapshot.identity.linkCount ?? 1,
            mtimeNs: snapshot.mtimeNs,
          },
          digest
        );
        return true;
      }
      const hash = await quickHash(filePath);
      this.#signal?.throwIfAborted();
      return hash === expected.quickHash;
    } catch {
      this.#signal?.throwIfAborted();
      return false;
    }
  }

  async #placedReviewedMove(planId: string, file: PlannedFile): Promise<boolean> {
    this.#signal?.throwIfAborted();
    if (
      file.strategy !== "move" ||
      (isCopiedMove(file) &&
        !this.options.reviewedCrossDeviceMoves?.some(
          (entry) => entry.sourcePath === file.sourcePath && entry.targetPath === file.targetPath
        )) ||
      !file.sourceContentSha256 ||
      file.sourceLinkCount !== 1
    )
      return false;
    try {
      await fsp.lstat(file.sourcePath);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const step = await this.db
      .selectFrom("file_operations")
      .select(["state", "attempt", "expected"])
      .where("plan_id", "=", planId)
      .where("kind", "=", "place")
      .where("source_path", "=", file.sourcePath)
      .where("target_path", "=", file.targetPath)
      .executeTakeFirst();
    // A native child may be cancelled after the rename syscall, leaving a review-state step.
    // Only the original object's complete-byte proof below can authorize its explicit recovery.
    if (!step || step.attempt < 1 || !["done", "in_progress", "needs_review"].includes(step.state))
      return false;
    if (!this.options.verifyTarget || !(await this.options.verifyTarget(file.targetPath)))
      return false;
    const receipt = (JSON.parse(step.expected) as StepExpectation).targetReceipt;
    if (
      isCopiedMove(file) &&
      (!receipt ||
        !(await this.#copyReceiptFor({ id: planId, files: [file] } as ImportPlan, file.targetPath)))
    )
      return false;
    if (isCopiedMove(file)) {
      const unlink = await this.db
        .selectFrom("file_operations")
        .select(["attempt", "expected"])
        .where("plan_id", "=", planId)
        .where("kind", "=", "unlink")
        .where("source_path", "=", file.sourcePath)
        .where("target_path", "=", file.targetPath)
        .executeTakeFirst();
      const intent = unlink
        ? (JSON.parse(unlink.expected) as StepExpectation).copiedSourceRetirement
        : undefined;
      if (
        !unlink ||
        unlink.attempt < 1 ||
        !intent ||
        intent.token !== copiedSourceRetirementToken(planId, file.sourcePath, file.targetPath) ||
        intent.sha256 !== file.sourceContentSha256 ||
        intent.source.inode !== file.sourceInode ||
        intent.source.deviceId !== file.sourceDevice
      )
        return false;
    }
    const target = await sourceContentSnapshot(file.targetPath, undefined, this.#signal).catch(
      () => null
    );
    this.#signal?.throwIfAborted();
    return Boolean(
      target &&
      target.identity.type === "file" &&
      target.identity.deviceId === (isCopiedMove(file) ? receipt?.deviceId : file.sourceDevice) &&
      target.identity.inode === (isCopiedMove(file) ? receipt?.inode : file.sourceInode) &&
      target.identity.sizeBytes === file.sizeBytes &&
      target.identity.linkCount === 1 &&
      target.sha256 === file.sourceContentSha256
    );
  }

  /**
   * S8 — (dev, ino) changed but path, type, size, link count (and mtime when this execution recorded
   * one) still match — e.g. the Unraid mover moved the file between cache and array. Never proceeds:
   * the content is re-hashed against the reviewed SHA-256; a re-proven file is reported for an
   * identity-evidence refresh (re-plan), anything unprovable becomes review work. Returns null when
   * the observation is an ordinary replacement (the caller's REPLACED refusal applies).
   */
  async #identityDrift(sourcePath: string, expected: StepExpectation): Promise<string | null> {
    if (expected.sourceDevice === undefined || expected.sourceInode === undefined) return null;
    const proven = this.#proven.get(path.resolve(sourcePath));
    const observation = await observeIdentityFence(
      sourcePath,
      {
        deviceId: expected.sourceDevice,
        inode: expected.sourceInode,
        type: expected.sourceType ?? "other",
        sizeBytes: expected.sizeBytes,
        ...(expected.sourceLinkCount === undefined ? {} : { linkCount: expected.sourceLinkCount }),
        ...(proven &&
        proven.fence.type === "file" &&
        proven.sha256 === expected.sourceContentSha256 &&
        proven.fence.inode === expected.sourceInode
          ? { mtimeNs: proven.fence.mtimeNs }
          : {}),
        ...(expected.sourceContentSha256 ? { sha256: expected.sourceContentSha256 } : {}),
      },
      this.#signal
    );
    this.#signal?.throwIfAborted();
    const from = `(dev ${expected.sourceDevice}, inode ${expected.sourceInode})`;
    if (observation.status === "drift-reverified")
      return `IDENTITY_DRIFT_REVERIFIED: identity changed ${from} → (dev ${observation.current.deviceId}, inode ${observation.current.inode}) with unchanged path, size and full SHA-256; no destructive step taken — re-plan to refresh the identity evidence`;
    if (observation.status === "drift-unproven")
      return `IDENTITY_DRIFT_UNPROVEN: identity changed ${from} → (dev ${observation.current.deviceId}, inode ${observation.current.inode}) with unchanged path and size, but ${observation.reason}; review required`;
    return null;
  }

  /**
   * V3-H8 — pre-syscall SOURCE-OBJECT fence. Immediately before any source-consuming syscall
   * (hardlink/reflink/copy/move/unlink) the source path must still resolve (via lstat) to the exact
   * (dev, ino, type, size) the plan recorded. If the inode/device/type changed since planning the op
   * is refused — SOURCE_REPLACED — EVEN IF the bytes are identical: the operator reviewed an object
   * identity, not a path. Returns null when intact, or a human reason when replaced.
   * V4-J1 — a source-consuming step with NO captured identity is REFUSED here too (defense in depth
   * behind #legacyPlanRefusal): new plans always capture it, so this only ever fires for a legacy plan,
   * which must be replanned rather than operated on blind.
   */
  async #sourceReplaced(sourcePath: string, expected: StepExpectation): Promise<string | null> {
    this.#signal?.throwIfAborted();
    if (expected.sourceInode === undefined) {
      return "MISSING_SOURCE_IDENTITY: legacy plan has no captured source object identity — replan required";
    }
    let obj;
    try {
      obj = await lstatSourceIdentity(sourcePath);
    } catch {
      this.#signal?.throwIfAborted();
      return "source is gone since planning";
    }
    this.#signal?.throwIfAborted();
    if (obj.type !== expected.sourceType)
      return `source type changed since planning (${expected.sourceType} → ${obj.type})`;
    if (
      obj.inode !== expected.sourceInode ||
      (expected.sourceDevice !== undefined && obj.deviceId !== expected.sourceDevice)
    ) {
      const drift = await this.#identityDrift(sourcePath, expected);
      if (drift) return drift;
      return `source was REPLACED since planning — planned (dev ${expected.sourceDevice ?? "?"}, inode ${expected.sourceInode}) but found (dev ${obj.deviceId}, inode ${obj.inode}); refusing to operate on a different object`;
    }
    if (obj.sizeBytes !== expected.sizeBytes)
      return `source size changed since planning (${expected.sizeBytes} → ${obj.sizeBytes})`;
    if (expected.sourceLinkCount !== undefined && obj.linkCount !== expected.sourceLinkCount)
      return "source hardlink ownership changed since planning";
    if (expected.sourceContentSha256) {
      // S3 — one complete read per execution; later fences reuse it while (dev, ino, size,
      // nlink, mtimeNs) is unchanged. The digest-bound rename re-reads at the consuming syscall.
      if (await this.#provenEntry(sourcePath, expected.sourceContentSha256)) return null;
      const snapshot = await sourceContentSnapshot(sourcePath, obj, this.#signal).catch(() => null);
      this.#signal?.throwIfAborted();
      if (!snapshot) return "source content changed while its reviewed digest was being verified";
      if (snapshot.sha256 !== expected.sourceContentSha256) {
        return "source bytes no longer match the reviewed full SHA-256";
      }
      this.#remember(
        sourcePath,
        {
          ...snapshot.identity,
          linkCount: snapshot.identity.linkCount ?? 1,
          mtimeNs: snapshot.mtimeNs,
        },
        snapshot.sha256
      );
    }
    return null;
  }

  /** S4 — persist a created partial's exact identity before any byte is copied into it. */
  async #recordPartialCreated(
    planId: string,
    stepIndex: number,
    partialPath: string,
    identity: SourceObjectIdentity
  ): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    // The copy step removed any earlier partial at this name before the exclusive create.
    await this.db
      .updateTable("import_partial_artifacts")
      .set({ removed_at: now })
      .where("plan_id", "=", planId)
      .where("path", "=", partialPath)
      .where("removed_at", "is", null)
      .execute();
    await this.db
      .insertInto("import_partial_artifacts")
      .values({
        id,
        plan_id: planId,
        step_index: stepIndex,
        path: partialPath,
        device_id: identity.deviceId,
        inode: identity.inode,
        sha256: null,
        source_fence: null,
        created_at: now,
        removed_at: null,
      })
      .execute();
    return id;
  }

  async #recordCopyReceipt(recordId: string, receipt: CopyReceipt): Promise<void> {
    await this.db
      .updateTable("import_partial_artifacts")
      .set({ sha256: receipt.sha256, source_fence: JSON.stringify(receipt.source) })
      .where("id", "=", recordId)
      .execute();
  }

  /**
   * S6 — the streamed copy receipt for a file whose source is unlinked after placement (a
   * cross-device move). Undefined for copies that keep their source, and for journals created
   * before receipts existed (the unlink step then requires a full source/target comparison).
   */
  async #copyReceiptFor(
    plan: ImportPlan,
    targetPath: string
  ): Promise<{ sha256: string; source: ContentFence } | undefined> {
    const file = plan.files.find((candidate) => candidate.targetPath === targetPath);
    if (!file || file.strategy !== "move" || !isCopiedMove(file)) return undefined;
    const cached = this.#copyReceipts.get(path.resolve(targetPath));
    if (cached) return cached;
    const relocation = this.options.reviewedCrossDeviceMoves?.some(
      (entry) => entry.sourcePath === file.sourcePath && entry.targetPath === targetPath
    );
    const placed = relocation ? await lstatSourceIdentity(targetPath).catch(() => null) : null;
    let query = this.db
      .selectFrom("import_partial_artifacts")
      .select(["sha256", "source_fence"])
      .where("plan_id", "=", plan.id)
      .where("path", "=", partialPathFor(targetPath))
      .where("sha256", "is not", null)
      .orderBy("created_at", "desc");
    // The sweeper may have removed a leftover partial NAME after placement; the recorded
    // object remains the placed copy. Only the reviewed move's exact target identity admits it.
    query = placed
      ? query.where("device_id", "=", placed.deviceId).where("inode", "=", placed.inode)
      : query.where("removed_at", "is", null);
    const row = await query.executeTakeFirst();
    if (!row?.sha256 || !row.source_fence || !/^[a-f0-9]{64}$/.test(row.sha256)) return undefined;
    try {
      const source = JSON.parse(row.source_fence) as ContentFence;
      if (typeof source?.inode !== "string" || typeof source.mtimeNs !== "string") return undefined;
      return { sha256: row.sha256, source };
    } catch {
      return undefined;
    }
  }

  async #ownedReviewedCopyTarget(
    planId: string,
    targetPath: string,
    expected: StepExpectation
  ): Promise<boolean> {
    const target = await lstatSourceIdentity(targetPath).catch(() => null);
    if (!target || target.type !== "file" || target.sizeBytes !== expected.sizeBytes) return false;
    const record = await this.db
      .selectFrom("import_partial_artifacts")
      .select(["device_id", "inode", "sha256"])
      .where("plan_id", "=", planId)
      .where("path", "=", partialPathFor(targetPath))
      .where("device_id", "=", target.deviceId)
      .where("inode", "=", target.inode)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    if (!record || record.sha256 !== expected.sourceContentSha256) return false;
    if (
      !target ||
      target.type !== "file" ||
      target.deviceId !== record.device_id ||
      target.inode !== record.inode ||
      target.sizeBytes !== expected.sizeBytes
    )
      return false;
    if (target.linkCount === 1) return true;
    const partial = await lstatSourceIdentity(partialPathFor(targetPath)).catch(() => null);
    return (
      target.linkCount === 2 &&
      !!partial &&
      partial.type === "file" &&
      partial.linkCount === 2 &&
      partial.deviceId === target.deviceId &&
      partial.inode === target.inode
    );
  }

  /** Cancellation only after the caller retired its rename intent; never remove unknown artifacts. */
  async cleanupReviewedCopyPartials(planId: string): Promise<void> {
    const refusal = await reviewedRelocationSupport(this.options.reviewedCrossDeviceMoves ?? []);
    if (refusal) throw new Error(refusal);
    const capability = await this.options.authorizeWrite();
    if (!capability) throw new Error("Reviewed partial cleanup is disabled");
    assertCapability(capability, "FILESYSTEM_WRITE", "import.cleanup-reviewed");
    const row = await this.db
      .selectFrom("import_plans")
      .select(["plan", "status"])
      .where("id", "=", planId)
      .executeTakeFirstOrThrow();
    if (row.status !== "invalidated") throw new Error("Partial cleanup requires a cancelled plan");
    const plan = JSON.parse(row.plan) as ImportPlan;
    for (const scope of this.options.reviewedCrossDeviceMoves ?? []) {
      const result = await this.#discardReviewedPartial(plan, scope.targetPath, scope);
      if (result) throw new Error(result);
    }
  }

  async #discardReviewedPartial(
    plan: ImportPlan,
    targetPath: string,
    scope: NonNullable<ExecutorOptions["reviewedCrossDeviceMoves"]>[number]
  ): Promise<string | null> {
    const file = plan.files.find(
      (entry) =>
        entry.targetPath === targetPath &&
        entry.sourcePath === scope.sourcePath &&
        isCopiedMove(entry) &&
        entry.strategy === "move"
    );
    if (!file || !file.sourceContentSha256) return "REVIEWED_COPY_SCOPE_CHANGED";
    const partialPath = partialPathFor(targetPath);
    const parkedPath = path.join(
      path.dirname(partialPath),
      `.mediarr-xmove-${copiedSourceRetirementToken(plan.id, partialPath, file.sourcePath)}`
    );
    const candidatePath = await fsp
      .lstat(partialPath)
      .then(() => partialPath)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return parkedPath;
        throw error;
      });
    const current = await lstatSourceIdentity(candidatePath).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    );
    if (!current) return null;
    const record = await this.db
      .selectFrom("import_partial_artifacts")
      .select(["id", "device_id", "inode"])
      .where("plan_id", "=", plan.id)
      .where("path", "=", partialPath)
      .where("removed_at", "is", null)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    if (
      !record ||
      current.deviceId !== record.device_id ||
      current.inode !== record.inode ||
      current.type !== "file" ||
      current.linkCount !== 1
    )
      return "UNOWNED_REVIEWED_PARTIAL";
    const source = await sourceContentSnapshot(file.sourcePath, undefined, this.#signal);
    if (
      source.identity.deviceId !== file.sourceDevice ||
      source.identity.inode !== file.sourceInode ||
      source.sha256 !== file.sourceContentSha256 ||
      source.identity.linkCount !== 1
    )
      return "REVIEWED_COPY_SOURCE_CHANGED";
    const partial = await sourceContentSnapshot(candidatePath, current, this.#signal);
    const result = await retireCopiedSource({
      sourcePath: partialPath,
      targetPath: file.sourcePath,
      source: partial.identity,
      target: source.identity,
      sha256: partial.sha256,
      targetSha256: source.sha256,
      sourceContainment: {
        ...scope.targetContainment,
        targetPath: partialPath,
        relativePath: path.posix.join(
          path.posix.dirname(scope.targetContainment.relativePath),
          path.basename(partialPath)
        ),
      },
      targetContainment: scope.sourceContainment,
      token: copiedSourceRetirementToken(plan.id, partialPath, file.sourcePath),
    });
    if (!["done", "gone", "done-durability-unconfirmed"].includes(result))
      return `PARTIAL_CLEANUP_REVIEW: ${result}`;
    await this.db
      .updateTable("import_partial_artifacts")
      .set({ removed_at: nowIso() })
      .where("id", "=", record.id)
      .execute();
    return null;
  }

  async #applyMode(plan: ImportPlan, filePath: string): Promise<void> {
    if (!plan.permissions.mode || process.platform === "win32") return;
    await fsp.chmod(filePath, parseInt(plan.permissions.mode, 8)).catch(() => undefined);
  }

  async #markStep(
    step: FileOperationsTable,
    state: FileOperationsTable["state"],
    error?: string,
    expected?: StepExpectation,
    plan?: ImportPlan
  ): Promise<boolean> {
    let admitted = true;
    await this.#journalWrite(
      step.plan_id,
      async (db) => {
        const expectation = JSON.parse(step.expected) as StepExpectation;
        if (
          state === "in_progress" &&
          step.source_path &&
          (step.kind === "hardlink" ||
            step.kind === "unlink" ||
            (step.kind === "place" && expectation.placeMode === "rename-source"))
        ) {
          // Commit a destructive intent under the same inventory lock used to claim an original.
          // The derivation's paired guard rejects that intent before releasing this lock.
          let assets = db
            .selectFrom("file_assets")
            .select("id")
            .where((eb) =>
              eb.or([
                eb("path", "=", step.source_path!),
                eb.and([
                  eb("device_id", "=", expectation.sourceDevice ?? ""),
                  eb("inode", "=", expectation.sourceInode ?? ""),
                ]),
              ])
            )
            .orderBy("id")
            .limit(129);
          if (isPostgresDb(db)) assets = assets.forUpdate();
          const locked = await assets.execute();
          if (!isPostgresDb(db)) {
            for (const asset of locked)
              await db
                .updateTable("file_assets")
                .set({ updated_at: sql.ref("updated_at") })
                .where("id", "=", asset.id)
                .execute();
          }
          let ownedId: string | undefined;
          try {
            if (plan) ownedId = await this.#stagedDerivationScope(plan, db);
          } catch {
            admitted = false;
          }
          const ownPlacement =
            ownedId &&
            plan?.files[0]?.strategy === "move" &&
            step.source_path === plan.files[0].sourcePath &&
            step.target_path === plan.files[0].targetPath;
          if (
            locked.length > 128 ||
            (await hasProtectedFileClaim(
              db,
              {
                path: step.source_path,
                reviewedMusicRenditionRenamePlanId:
                  this.options.reviewedMusicRenditionRenamePlanId === step.plan_id
                    ? step.plan_id
                    : undefined,
                ...(expectation.sourceDevice && expectation.sourceInode
                  ? {
                      identity: {
                        deviceId: expectation.sourceDevice,
                        inode: expectation.sourceInode,
                      },
                    }
                  : {}),
              },
              ownPlacement && ownedId ? { exceptDerivationId: ownedId } : {}
            ))
          )
            admitted = false;
          if (!admitted) {
            await db
              .updateTable("file_operations")
              .set({
                state: "needs_review",
                error: "STAGED_DERIVATION_OWNS_SOURCE: retained original or private artifact",
                finished_at: nowIso(),
              })
              .where("id", "=", step.id)
              .execute();
            return;
          }
        }
        await db
          .updateTable("file_operations")
          .set({
            state,
            ...(expected ? { expected: JSON.stringify(expected) } : {}),
            ...(state === "in_progress"
              ? { attempt: step.attempt + 1, started_at: nowIso() }
              : { finished_at: nowIso() }),
            ...(error ? { error } : {}),
          })
          .where("id", "=", step.id)
          .execute();
      },
      state === "in_progress"
    );
    return admitted;
  }

  /** Resets a failed verify and its preceding copy back to pending (bounded retry). */
  async #resetStepPair(verifyStep: FileOperationsTable): Promise<void> {
    await this.#journalWrite(verifyStep.plan_id, async (db) => {
      await db
        .updateTable("file_operations")
        .set({ state: "pending" })
        .where("plan_id", "=", verifyStep.plan_id)
        .where("step_index", "in", [verifyStep.step_index - 1, verifyStep.step_index])
        .execute();
    });
  }

  async #setPlanStatus(
    planId: string,
    status: "planned" | "executing" | "completed" | "failed" | "needs_review" | "invalidated",
    error?: string
  ): Promise<void> {
    await this.#journalWrite(planId, async (db) => {
      await db
        .updateTable("import_plans")
        .set({
          status,
          updated_at: nowIso(),
          ...(status === "completed" ? { completed_at: nowIso() } : {}),
          ...(error !== undefined ? { error } : {}),
        })
        .where("id", "=", planId)
        .execute();
    });
  }

  async #journalWrite(
    planId: string,
    write: (transaction: Db) => Promise<void>,
    atomic = false
  ): Promise<void> {
    const guard = this.options.guardJournalWrite;
    if (!guard && !atomic) return write(this.db);
    const admitted = async (trx: Db) => {
      await guard?.(trx, planId);
      await write(trx);
    };
    if (this.db.isTransaction) await admitted(this.db);
    else await this.db.transaction().execute(admitted);
  }

  /**
   * H-multi-fs — durable, PER-FILESYSTEM space reservation. A plan can place files on several
   * filesystems; booking the whole plan's bytes against one volume both over-reserves that volume and
   * leaves the others unchecked, so concurrent plans could overcommit a shared volume. This inserts
   * ONE reservation row per target filesystem (keyed by its volume root) and verifies EACH filesystem
   * against the live sum of its reservations. A single failing volume rolls back the whole plan's
   * reservations (all-or-nothing). The returned handle is the plan id; release frees every row for it.
   */
  async #reserveSpace(
    plan: ImportPlan
  ): Promise<string | "insufficient" | "set_incomplete" | null> {
    // fall back to a single-volume reservation for any plan persisted before per-filesystem support
    const perVolume = (
      plan.volumeReservations ??
      (plan.requiredBytes > 0
        ? [{ deviceId: "", volumeRoot: plan.targetVolumeRoot, bytes: plan.requiredBytes }]
        : [])
    ).filter((v) => v.bytes > 0);
    if (perVolume.length === 0) return null;
    // deterministic filesystem ordering (by device id) so concurrent multi-FS plans lock in the same
    // order and cannot deadlock.
    const wanted = [...perVolume].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
    const wantedDevices = new Set(wanted.map((v) => v.deviceId));

    // RESUME VALIDATION (V3-H11): if this plan already booked reservations, the stored ACTIVE set must
    // EXACTLY equal the planned device set. A subset/superset means a prior attempt was interrupted
    // mid-set — never proceed on a partial set; fail closed and let the caller rebuild.
    const existing = await this.db
      .selectFrom("space_reservations")
      .select(["device_id"])
      .where("plan_id", "=", plan.id)
      .where("released_at", "is", null)
      .execute();
    if (existing.length > 0) {
      const existingDevices = new Set(existing.map((e) => e.device_id));
      const exactly =
        existingDevices.size === wantedDevices.size &&
        [...wantedDevices].every((d) => existingDevices.has(d));
      if (!exactly) {
        await this.#releaseReservation(plan.id);
        return "set_incomplete";
      }
    }

    // ATOMIC SET: capacity check for EACH filesystem + insert ALL rows in ONE transaction. If any FS
    // lacks capacity (or a crash is injected mid-set), the whole transaction rolls back — no partial
    // reservation survives. On PostgreSQL a transaction advisory lock serializes concurrent plans on
    // the same filesystem so they cannot both pass the check and overcommit.
    const outcome = await this.db
      .transaction()
      .execute(async (trx): Promise<"ok" | "insufficient"> => {
        if ((this.options.dialect ?? "sqlite") === "postgres")
          await sql`select pg_advisory_xact_lock(920184)`.execute(trx);
        for (const v of wanted) {
          const sum = await trx
            .selectFrom("space_reservations")
            .select((eb) => eb.fn.sum<number>("bytes").as("total"))
            .where("device_id", "=", v.deviceId)
            .where("released_at", "is", null)
            .where("plan_id", "!=", plan.id) // exclude our own rows (present on idempotent resume)
            .executeTakeFirstOrThrow();
          const free = await (this.options.freeBytesFn ?? freeBytes)(v.volumeRoot);
          if (free !== null && free < Number(sum.total ?? 0) + v.bytes + plan.minFreeBytes)
            return "insufficient";
        }
        if (existing.length === 0) {
          let i = 0;
          for (const v of wanted) {
            await trx
              .insertInto("space_reservations")
              .values({
                id: randomUUID(),
                plan_id: plan.id,
                device_id: v.deviceId,
                volume_root: v.volumeRoot,
                bytes: v.bytes,
                created_at: nowIso(),
                released_at: null,
              })
              .execute();
            if (
              this.options.reservationFailpoint &&
              i === this.options.reservationFailpoint.afterDeviceIndex
            ) {
              throw new Error("reservation-failpoint: crash after inserting one device row");
            }
            i++;
          }
        }
        return "ok";
      });
    return outcome === "insufficient" ? "insufficient" : plan.id;
  }

  /** Release EVERY reservation row this plan booked (across all filesystems). */
  async #releaseReservation(planId: string | "insufficient" | null): Promise<void> {
    if (!planId || planId === "insufficient") return;
    await this.db
      .updateTable("space_reservations")
      .set({ released_at: nowIso() })
      .where("plan_id", "=", planId)
      .where("released_at", "is", null)
      .execute();
  }

  async #importedFiles(planId: string): Promise<{ targetPath: string; sourcePath: string }[]> {
    const rows = await this.db
      .selectFrom("file_operations")
      .select(["kind", "source_path", "target_path", "state"])
      .where("plan_id", "=", planId)
      .where("kind", "in", ["hardlink", "reflink", "place"])
      .where("state", "=", "done")
      .execute();
    return rows
      .filter((r) => r.target_path && !r.target_path.endsWith(".mediarr-partial"))
      .map((r) => ({ targetPath: r.target_path!, sourcePath: r.source_path ?? "" }));
  }

  async #maybeCrash(stepIndex: number, when: "after-execute" | "after-mark"): Promise<void> {
    const fp = this.options.failpoint;
    if (fp && fp.stepIndex === stepIndex && fp.when === when) {
      throw new SimulatedCrashError(stepIndex);
    }
  }
}

class RetryStepError extends Error {}

function partialToFinal(partialPath: string): string {
  const dir = path.dirname(partialPath);
  const base = path.basename(partialPath);
  return path.join(dir, base.replace(/^\./, "").replace(/\.mediarr-partial$/, ""));
}

/**
 * Inventory reconciliation for a completed plan: stats every imported target and upserts it into
 * the file inventory with device/inode/link identity.
 */
export async function reconcileImportedFiles(
  db: Db,
  planId: string
): Promise<{ path: string; inode: string; linkCount: number }[]> {
  const rows = await db
    .selectFrom("file_operations")
    .select(["target_path", "kind", "state"])
    .where("plan_id", "=", planId)
    .where("kind", "in", ["hardlink", "reflink", "place"])
    .where("state", "=", "done")
    .execute();

  const results: { path: string; inode: string; linkCount: number }[] = [];
  for (const row of rows) {
    if (!row.target_path || row.target_path.endsWith(".mediarr-partial")) continue;
    const identity = await statIdentity(row.target_path).catch(() => null);
    if (!identity) continue;
    const now = nowIso();
    const existing = await db
      .selectFrom("file_assets")
      .select(["id", "path", "device_id", "inode", "size_bytes", "mtime", "media_info"])
      .where("path", "=", row.target_path)
      .executeTakeFirst();
    const values = {
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
      verified_at: now,
      missing_since: null,
      // A resumed import must not retain the prior file's release provenance at a reused path.
      // The acquisition orchestrator stamps selected-release evidence only after this reconcile.
      import_quality: null,
      import_revision: null,
      updated_at: now,
    };
    if (existing) {
      const current = { id: existing.id, path: row.target_path, device_id: identity.deviceId, inode: identity.inode, size_bytes: identity.sizeBytes, mtime: identity.mtime };
      const changed = existing.path !== current.path || existing.device_id !== current.device_id || existing.inode !== current.inode || Number(existing.size_bytes) !== current.size_bytes || existing.mtime !== current.mtime;
      // A new file at a reused path (a same-path upgrade) no longer matches the recorded quick hash.
      await db.updateTable("file_assets").set({ ...values, ...(changed ? { quick_hash: null } : {}), ...(changed && documentAnalysisIsStale(existing.media_info, current) ? { media_info: null } : {}) }).where("id", "=", existing.id).execute();
    } else {
      await db
        .insertInto("file_assets")
        .values({
          id: randomUUID(),
          path: row.target_path,
          media_info: null,
          quick_hash: null,
          post_processing_until: null,
          discovered_at: now,
          created_at: now,
          ...values,
        })
        .execute();
    }
    results.push({ path: row.target_path, inode: identity.inode, linkCount: identity.linkCount });
  }
  return results;
}
