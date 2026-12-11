import { randomUUID } from "node:crypto";
import type { Db, FileOperationsTable, RecycleItemsTable } from "@mediarr/database";
import { hasConsistentReadIsolation, isPostgresDb, nowIso, sql } from "@mediarr/database";
import { lstatSourceIdentity, sourceContentSnapshot } from "./fsops.js";
import {
  mediaIntegritySourceSnapshot,
  sameIntegritySource,
  type MediaIntegritySourceSnapshot,
} from "./mediatruth.js";
import {
  hasProtectedFileClaim,
  parseMusicRepresentationRelease,
  type MusicRepresentationRelease,
  type OwnershipGraph,
  type OwnerRef,
} from "./ownership.js";
import type { Recycler } from "./recycle.js";
import {
  assertDeletionTargetCurrent,
  hasOtherDeletionTargetReferences,
  lockDeletionFileAsset,
  DeletionTargetConflict,
  hasOtherMusicRenditionReferences,
  parseDeletionTargetWitness,
  type DeletionTargetWitness,
  deletionTargetResourceRef,
} from "./deletion-target.js";

export type PlannedDeletionAction = "recycle" | "preserve_shared" | "blocked_ambiguous";

export interface PlannedDeletionFile {
  fileAssetId: string;
  path: string;
  owner: OwnerRef;
  action: PlannedDeletionAction;
  sourceDevice: string | null;
  sourceInode: string | null;
  sourceType: "file" | "dir" | "symlink" | "other" | null;
  otherOwners: OwnerRef[];
  reason: string;
}

export interface JournaledDeletionPlan {
  targetWitness?: DeletionTargetWitness;
  /**
   * Ledger #279 / #42: the explicit release of exactly the reviewed Music rendition mappings for
   * this plan. Bound to this plan's id; every claim check of this plan passes it, nothing else does.
   */
  representationRelease?: MusicRepresentationRelease;
  kind: "deletion";
  version: 1;
  id: string;
  resourceRef: string;
  correlationId: string;
  createdAt: string;
  files: PlannedDeletionFile[];
}

export interface DeletionExecutionReport {
  status: "completed" | "needs_review";
  planId: string;
  reason?: string;
  recycledFiles: string[];
  preservedSharedFiles: string[];
  unresolvedFiles: string[];
}

/**
 * R4 deletion safety seam. Planning is durable and non-destructive; execution only recycles files
 * that the physical ownership graph proves uniquely owned. Journal rows are written before any
 * filesystem mutation and are resumable from durable recycle-bin evidence.
 */
export class DeletionExecutor {
  constructor(
    private readonly db: Db,
    private readonly ownership: OwnershipGraph,
    private readonly recycler: Recycler
  ) {}

  async createPlan(input: {
    targetWitness?: DeletionTargetWitness;
    resourceRef: string;
    files: { id: string; path: string }[];
    correlationId: string;
    /**
     * Content the caller's evidence was about, per file asset (e.g. reviewed corruption
     * evidence). A different file at the path is never recycled on that evidence.
     */
    expectedContent?: Record<string, MediaIntegritySourceSnapshot>;
    /**
     * A released rendition hold (ledger #279 / #42). The caller created the grant for this exact
     * plan id beforehand, so `planId` is required with it and must be the grant's plan.
     */
    representationRelease?: MusicRepresentationRelease;
    planId?: string;
  }): Promise<JournaledDeletionPlan> {
    const release = input.representationRelease
      ? parseMusicRepresentationRelease(input.representationRelease)
      : undefined;
    if ((release || input.planId !== undefined) && release?.planId !== input.planId)
      throw new DeletionTargetConflict("A rendition release must belong to its own deletion plan");
    const target = Object.hasOwn(input, "targetWitness")
      ? parseDeletionTargetWitness(input.targetWitness)
      : undefined;
    if (target) {
      if (
        input.resourceRef !== deletionTargetResourceRef(target) ||
        input.files.length !== 1 ||
        input.files[0]?.id !== target.fileAssetId
      )
        throw new DeletionTargetConflict("Deletion target does not match the requested file");
      await assertDeletionTargetCurrent(this.db, target);
    }
    const createdAt = nowIso();
    const files: PlannedDeletionFile[] = [];

    for (const file of input.files) {
      const owner: OwnerRef = { ownerKind: "library", ownerRef: file.id };
      const identity = await lstatSourceIdentity(file.path).catch(() => null);
      if (!identity || identity.type !== "file") {
        files.push({
          fileAssetId: file.id,
          path: file.path,
          owner,
          action: "blocked_ambiguous",
          sourceDevice: identity?.deviceId ?? null,
          sourceInode: identity?.inode ?? null,
          sourceType: identity?.type ?? null,
          otherOwners: [],
          reason: !identity ? "source missing while planning" : "source is not a regular file",
        });
        continue;
      }

      const pinned = input.expectedContent?.[file.id];
      if (pinned && (identity.deviceId !== pinned.deviceId || identity.inode !== pinned.inode)) {
        files.push({
          fileAssetId: file.id,
          path: file.path,
          owner,
          action: "blocked_ambiguous",
          sourceDevice: identity.deviceId,
          sourceInode: identity.inode,
          sourceType: identity.type,
          otherOwners: [],
          reason: "source changed since its evidence was reviewed",
        });
        continue;
      }

      await this.ownership.ingestLibraryFile(file.id, file.path);
      const ownershipPlan = await this.ownership.planDeletion(owner, {
        representationRelease: release,
      });
      const item = ownershipPlan.items.find((candidate) => candidate.path === file.path);
      const canonicalShared = target && (await hasOtherDeletionTargetReferences(this.db, target));
      const action: PlannedDeletionAction =
        !ownershipPlan.safe || !item
          ? "blocked_ambiguous"
          : canonicalShared || ownershipPlan.action === "remove-registration-only"
            ? "preserve_shared"
            : "recycle";
      files.push({
        fileAssetId: file.id,
        path: file.path,
        owner,
        action,
        sourceDevice: identity.deviceId,
        sourceInode: identity.inode,
        sourceType: identity.type,
        otherOwners: item?.otherOwners ?? [],
        reason: canonicalShared
          ? "another canonical consumer still references this file; preserve bytes"
          : (item?.reason ?? (ownershipPlan.notes.join("; ") || "ownership evidence unavailable")),
      });
    }

    const plan: JournaledDeletionPlan = {
      ...(target ? { targetWitness: target } : {}),
      ...(release ? { representationRelease: release } : {}),
      kind: "deletion",
      version: 1,
      id: release?.planId ?? randomUUID(),
      resourceRef: input.resourceRef,
      correlationId: input.correlationId,
      createdAt,
      files,
    };
    const recycleFiles = files.filter((file) => file.action === "recycle");
    const operations: FileOperationsTable[] = recycleFiles.map((file, stepIndex) => ({
      id: randomUUID(),
      plan_id: plan.id,
      step_index: stepIndex,
      kind: "recycle",
      source_path: file.path,
      target_path: null,
      expected: JSON.stringify({
        fileAssetId: file.fileAssetId,
        sourceDevice: file.sourceDevice,
        sourceInode: file.sourceInode,
        sourceType: file.sourceType,
        ...(input.expectedContent?.[file.fileAssetId]
          ? { expectedContent: input.expectedContent[file.fileAssetId] }
          : {}),
      }),
      state: "pending",
      attempt: 0,
      started_at: null,
      finished_at: null,
      error: null,
    }));

    const write = async (trx: Db) => {
      await trx
        .insertInto("import_plans")
        .values({
          id: plan.id,
          status: "planned",
          plan: JSON.stringify(plan),
          correlation_id: input.correlationId,
          created_at: createdAt,
          updated_at: createdAt,
          completed_at: null,
          error: null,
          op_count: operations.length,
        })
        .execute();
      for (const operation of operations) {
        await trx.insertInto("file_operations").values(operation).execute();
      }
    };
    if (this.db.isTransaction) await write(this.db);
    else await this.db.transaction().execute(write);
    return plan;
  }

  /** Read a durable deletion plan without exposing the mutable journal row to callers. */
  async getPlan(planId: string): Promise<JournaledDeletionPlan | null> {
    const row = await this.db
      .selectFrom("import_plans")
      .select("plan")
      .where("id", "=", planId)
      .executeTakeFirst();
    return row ? this.#parse(row.plan) : null;
  }

  /**
   * A caller can discover a policy/ownership conflict after creating a durable preview but before
   * execution. Preserve that preview as auditable review evidence rather than leaving it looking
   * executable or attempting a best-effort cleanup.
   */
  async markNeedsReview(planId: string, reason: string): Promise<void> {
    await this.db
      .updateTable("import_plans")
      .set({ status: "needs_review", error: reason, updated_at: nowIso() })
      .where("id", "=", planId)
      .where("status", "in", ["planned", "executing"])
      .execute();
  }

  async execute(
    planId: string,
    reason: string,
    options: { assertActive?: () => Promise<void> } = {}
  ): Promise<DeletionExecutionReport> {
    const row = await this.db
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", planId)
      .executeTakeFirst();
    if (!row) throw new Error(`Unknown deletion plan ${planId}`);
    const plan = this.#parse(row.plan);
    if (row.status === "completed") return this.#report(plan, "completed");
    if (["failed", "needs_review", "invalidated", "cancelled"].includes(row.status)) {
      return this.#report(plan, "needs_review", row.error ?? "deletion plan is not executable");
    }
    if (plan.targetWitness) {
      try {
        await assertDeletionTargetCurrent(this.db, plan.targetWitness);
        if (
          plan.files.some((file) => file.action === "recycle") &&
          (await hasOtherDeletionTargetReferences(this.db, plan.targetWitness))
        )
          throw new DeletionTargetConflict(
            "Canonical sharing changed after review; review removal again."
          );
      } catch (error) {
        const why = error instanceof Error ? error.message : "Deletion target requires review";
        await this.#setPlanStatus(planId, "needs_review", why);
        return this.#report(plan, "needs_review", why);
      }
    }
    const release = plan.representationRelease;
    for (const file of plan.files) {
      if (
        await hasProtectedFileClaim(this.db, {
          fileAssetId: file.fileAssetId,
          path: file.path,
          ...(file.sourceDevice !== null && file.sourceInode !== null
            ? { identity: { deviceId: file.sourceDevice, inode: file.sourceInode } }
            : {}),
          representationRelease: release,
        })
      ) {
        const why = "active staged derivation prevents deletion of its source or owned artifact";
        await this.#setPlanStatus(planId, "needs_review", why);
        return this.#report(plan, "needs_review", why);
      }
    }
    const blocked = plan.files.filter((file) => file.action === "blocked_ambiguous");
    if (blocked.length > 0) {
      const why = `ownership or source identity is ambiguous for ${blocked.length} file(s)`;
      await this.#setPlanStatus(planId, "needs_review", why);
      return this.#report(plan, "needs_review", why);
    }

    await this.#setPlanStatus(planId, "executing", null);
    const operations = await this.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", planId)
      .orderBy("step_index")
      .execute();

    for (const operation of operations) {
      if (operation.state === "done") continue;
      const expected = JSON.parse(operation.expected) as {
        fileAssetId: string;
        sourceDevice: string;
        sourceInode: string;
        sourceType: string;
        expectedContent?: MediaIntegritySourceSnapshot;
      };
      const sourcePath = operation.source_path!;
      const live = await lstatSourceIdentity(sourcePath).catch(() => null);
      if (!live) {
        const evidence = await this.#recycleEvidence(
          sourcePath,
          plan.createdAt,
          expected,
          operation.id
        );
        if (!evidence) {
          const why = `source missing without matching recycle evidence: ${sourcePath}`;
          await this.#review(planId, operation.id, why);
          return this.#report(plan, "needs_review", why);
        }
        if (
          !(await this.#finishOperation(
            operation.id,
            expected.fileAssetId,
            sourcePath,
            expected,
            release
          ))
        ) {
          const why = "active staged derivation prevents recycled source metadata completion";
          await this.#review(planId, operation.id, why);
          return this.#report(plan, "needs_review", why);
        }
        continue;
      }
      if (
        live.type !== "file" ||
        live.deviceId !== expected.sourceDevice ||
        live.inode !== expected.sourceInode ||
        live.type !== expected.sourceType
      ) {
        const why = `source identity changed after review: ${sourcePath}`;
        await this.#review(planId, operation.id, why);
        return this.#report(plan, "needs_review", why);
      }

      const currentOwnership = await this.ownership.planDeletion(
        { ownerKind: "library", ownerRef: expected.fileAssetId },
        { representationRelease: release }
      );
      const currentItem = currentOwnership.items.find((item) => item.path === sourcePath);
      if (
        !currentOwnership.safe ||
        currentOwnership.action !== "data-removable-after-contracts" ||
        !currentItem ||
        currentItem.otherOwners.length > 0
      ) {
        const why = `ownership changed after review: ${sourcePath}`;
        await this.#review(planId, operation.id, why);
        return this.#report(plan, "needs_review", why);
      }

      if (
        !(await this.#admitOperation(operation, expected, sourcePath, plan.targetWitness, release))
      ) {
        const why = "active staged derivation or changed operation prevents deletion admission";
        await this.#review(planId, operation.id, why);
        return this.#report(plan, "needs_review", why);
      }
      try {
        const snapshot = await sourceContentSnapshot(sourcePath, live);
        if (
          await hasProtectedFileClaim(this.db, {
            fileAssetId: expected.fileAssetId,
            path: sourcePath,
            identity: snapshot.identity,
            representationRelease: release,
          })
        ) {
          const why = "active staged derivation claimed the source before recycling";
          await this.#review(planId, operation.id, why);
          return this.#report(plan, "needs_review", why);
        }
        if (expected.expectedContent) {
          // The last check before the effect: same bytes the reviewed evidence described.
          const current = await mediaIntegritySourceSnapshot(sourcePath).catch(() => null);
          if (!current || !sameIntegritySource(current, expected.expectedContent)) {
            const why = `content changed after its evidence was reviewed: ${sourcePath}`;
            await this.#review(planId, operation.id, why);
            return this.#report(plan, "needs_review", why);
          }
        }
        const reviewed = {
          ...(plan.targetWitness ? { targetWitness: plan.targetWitness } : {}),
          intentId: operation.id,
          expectedSource: live,
          sha256: snapshot.sha256,
        };
        if (options.assertActive) {
          // A required live authority fence must reach the source-consuming move. Never
          // downgrade to the unfenced recycler when a caller supplies one.
          if (!this.recycler.recycleFileReviewedFenced)
            throw new Error("Reviewed recycling with a live execution fence is required");
          await this.recycler.recycleFileReviewedFenced(sourcePath, reason, reviewed, options.assertActive);
        } else {
          await this.recycler.recycleFile(sourcePath, reason, reviewed);
        }
      } catch (error) {
        const evidence = await this.#recycleEvidence(
          sourcePath,
          plan.createdAt,
          expected,
          operation.id
        );
        if (!evidence) {
          const why = error instanceof Error ? error.message : String(error);
          await this.#review(planId, operation.id, why);
          return this.#report(plan, "needs_review", why);
        }
      }
      if (
        !(await this.#finishOperation(
          operation.id,
          expected.fileAssetId,
          sourcePath,
          expected,
          release
        ))
      ) {
        const why = "active staged derivation prevents recycled source metadata completion";
        await this.#review(planId, operation.id, why);
        return this.#report(plan, "needs_review", why);
      }
    }
    return this.#report(plan, "completed");
  }

  /**
   * Called only after the owning entity/representation rows were removed successfully. This keeps
   * ownership truth aligned if database cleanup itself fails after filesystem execution.
   */
  /**
   * `keepClaimsFor`: preserved shared assets that stay linked to their library entry keep their
   * active library claim; every other planned owner is deactivated as before.
   */
  async finalize(
    planId: string,
    options: { keepClaimsFor?: readonly string[] } = {}
  ): Promise<void> {
    const keep = new Set(options.keepClaimsFor ?? []);
    const finalize = async (trx: Db) => {
      if (isPostgresDb(trx) && (await hasConsistentReadIsolation(trx)))
        throw new Error("deletion finalization requires a fresh READ COMMITTED transaction");
      const row = await trx
        .selectFrom("import_plans")
        .select(["plan", "status"])
        .where("id", "=", planId)
        .executeTakeFirstOrThrow();
      if (row.status === "needs_review")
        throw new Error("cannot finalize a deletion plan that needs review");
      const pending = await trx
        .selectFrom("file_operations")
        .select("id")
        .where("plan_id", "=", planId)
        .where("state", "!=", "done")
        .executeTakeFirst();
      if (pending) throw new Error("cannot finalize an incomplete deletion plan");
      const plan = this.#parse(row.plan);
      for (const fileAssetId of [...new Set(plan.files.map((file) => file.fileAssetId))].sort()) {
        await this.#lockFileAsset(trx, fileAssetId);
      }
      for (const file of plan.files) {
        if (
          await hasProtectedFileClaim(trx, {
            fileAssetId: file.fileAssetId,
            path: file.path,
            ...(file.sourceDevice !== null && file.sourceInode !== null
              ? { identity: { deviceId: file.sourceDevice, inode: file.sourceInode } }
              : {}),
            representationRelease: plan.representationRelease,
          })
        )
          throw new Error("active staged derivation prevents deletion finalization");
      }
      for (const file of plan.files) {
        if (
          plan.targetWitness &&
          file.action === "preserve_shared" &&
          (await hasOtherDeletionTargetReferences(trx, plan.targetWitness))
        )
          continue;
        if (file.action === "preserve_shared" && keep.has(file.fileAssetId)) continue;
        await this.ownership.deactivateOwner(file.owner, trx);
      }
      const now = nowIso();
      await trx
        .updateTable("import_plans")
        .set({ status: "completed", updated_at: now, completed_at: now, error: null })
        .where("id", "=", planId)
        .execute();
    };
    if (this.db.isTransaction) return finalize(this.db);
    const transaction = this.db.transaction();
    await (
      isPostgresDb(this.db) ? transaction.setIsolationLevel("read committed") : transaction
    ).execute(finalize);
  }

  #parse(raw: string): JournaledDeletionPlan {
    const plan = JSON.parse(raw) as Partial<JournaledDeletionPlan>;
    if (plan.kind !== "deletion" || plan.version !== 1 || !Array.isArray(plan.files)) {
      throw new Error("journal row is not a supported deletion plan");
    }
    if (Object.hasOwn(plan, "targetWitness")) {
      const target = parseDeletionTargetWitness(plan.targetWitness);
      if (
        plan.resourceRef !== deletionTargetResourceRef(target) ||
        plan.files.length !== 1 ||
        plan.files[0]?.fileAssetId !== target.fileAssetId
      )
        throw new Error("Deletion target witness does not match its plan");
      plan.targetWitness = target;
    }
    if (Object.hasOwn(plan, "representationRelease")) {
      const release = parseMusicRepresentationRelease(plan.representationRelease);
      if (release.planId !== plan.id)
        throw new Error("Music rendition release does not belong to its plan");
      plan.representationRelease = release;
    }
    return plan as JournaledDeletionPlan;
  }

  async #recycleEvidence(
    sourcePath: string,
    createdAt: string,
    expected: { sourceDevice: string; sourceInode: string; sourceType: string },
    intentId: string
  ): Promise<RecycleItemsTable | undefined> {
    // Recovery must prove the reviewed file moved, not merely find an unrelated row for this path.
    // Permission/I/O errors are not proof that a source is absent.
    try {
      await lstatSourceIdentity(sourcePath);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    await this.recycler.recoverIntent?.(intentId);
    let evidence = await this.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("id", "=", intentId)
      .where("restored_at", "is", null)
      .where("purged_at", "is", null)
      .orderBy("deleted_at", "desc")
      .executeTakeFirst();
    if (!evidence) {
      // Pre-intent deletion journals may have a random recycle receipt ID. Preserve their
      // same-device inode recovery, but never use this weaker lookup for a new durable intent.
      const intent = await this.db
        .selectFrom("recycle_intents")
        .select("id")
        .where("id", "=", intentId)
        .executeTakeFirst();
      if (!intent)
        evidence = await this.db
          .selectFrom("recycle_items")
          .selectAll()
          .where("original_path", "=", sourcePath)
          .where("deleted_at", ">=", createdAt)
          .where("restored_at", "is", null)
          .where("purged_at", "is", null)
          .orderBy("deleted_at", "desc")
          .executeTakeFirst();
    }
    if (!evidence || expected.sourceType !== "file") return undefined;
    const recycled = await lstatSourceIdentity(evidence.recycle_path).catch(() => null);
    // Same-device rename preserves identity. Cross-device copy changes it; without a durable
    // reviewed content digest, interrupted cross-device recycling requires operator review.
    return recycled?.type === "file" &&
      recycled.deviceId === expected.sourceDevice &&
      recycled.inode === expected.sourceInode
      ? evidence
      : undefined;
  }

  async #lockFileAsset(trx: Db, fileAssetId: string): Promise<void> {
    await lockDeletionFileAsset(trx, fileAssetId);
  }

  async #admitOperation(
    operation: FileOperationsTable,
    expected: { fileAssetId: string; sourceDevice: string; sourceInode: string },
    sourcePath: string,
    target?: DeletionTargetWitness,
    release?: MusicRepresentationRelease
  ): Promise<boolean> {
    const transaction = this.db.transaction();
    return (
      isPostgresDb(this.db) ? transaction.setIsolationLevel("read committed") : transaction
    ).execute(async (trx) => {
      await this.#lockFileAsset(trx, expected.fileAssetId);
      if (target && (await hasOtherDeletionTargetReferences(trx, target))) return false;
      if (release) {
        // a released rendition file must still be exactly the released mapping and belong to
        // nothing else, re-checked under the same file lock the binding paths take
        const released = await trx
          .selectFrom("music_representation_release_files as r")
          .innerJoin("music_representation_release_grants as g", "g.id", "r.grant_id")
          .select(["r.representation_id", "r.track_id"])
          .where("g.id", "=", release.grantId)
          .where("g.plan_id", "=", release.planId)
          .where("g.status", "=", "active")
          .where("r.file_asset_id", "=", expected.fileAssetId)
          .execute();
        if (released.length !== 1) return false;
        if (
          await hasOtherMusicRenditionReferences(trx, {
            representationId: released[0]!.representation_id,
            trackId: released[0]!.track_id,
            fileAssetId: expected.fileAssetId,
          })
        )
          return false;
      }
      // Paired admission: derivation materialization takes this same file lock and refuses
      // active destructive journal intents. Commit the intent before releasing the lock;
      // never retain this transaction over Recycler, which writes its own durable intents.
      if (
        await hasProtectedFileClaim(trx, {
          fileAssetId: expected.fileAssetId,
          path: sourcePath,
          identity: { deviceId: expected.sourceDevice, inode: expected.sourceInode },
          representationRelease: release,
        })
      )
        return false;
      const result = await trx
        .updateTable("file_operations")
        .set({
          state: "in_progress",
          attempt: sql`attempt + 1`,
          started_at: operation.started_at ?? nowIso(),
          error: null,
        })
        .where("id", "=", operation.id)
        .where("plan_id", "=", operation.plan_id)
        .where("state", "in", ["pending", "in_progress"])
        .executeTakeFirst();
      return result.numUpdatedRows === 1n;
    });
  }

  async #finishOperation(
    operationId: string,
    fileAssetId: string,
    sourcePath: string,
    identity: { sourceDevice: string; sourceInode: string },
    release?: MusicRepresentationRelease
  ): Promise<boolean> {
    const now = nowIso();
    const transaction = this.db.transaction();
    return (
      isPostgresDb(this.db) ? transaction.setIsolationLevel("read committed") : transaction
    ).execute(async (trx) => {
      await this.#lockFileAsset(trx, fileAssetId);
      // The filesystem effect may already have happened. Keep its receipt without adopting metadata.
      if (
        await hasProtectedFileClaim(trx, {
          fileAssetId,
          path: sourcePath,
          identity: { deviceId: identity.sourceDevice, inode: identity.sourceInode },
          representationRelease: release,
        })
      )
        return false;
      await trx
        .updateTable("file_operations")
        .set({ state: "done", finished_at: now, error: null })
        .where("id", "=", operationId)
        .execute();
      await trx
        .updateTable("file_assets")
        .set({ missing_since: now, updated_at: now })
        .where("id", "=", fileAssetId)
        .execute();
      return true;
    });
  }

  async #review(planId: string, operationId: string, reason: string): Promise<void> {
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("file_operations")
        .set({ state: "needs_review", finished_at: now, error: reason })
        .where("id", "=", operationId)
        .execute();
      await trx
        .updateTable("import_plans")
        .set({ status: "needs_review", updated_at: now, error: reason })
        .where("id", "=", planId)
        .execute();
    });
  }

  async #setPlanStatus(
    planId: string,
    status: "executing" | "needs_review",
    error: string | null
  ): Promise<void> {
    await this.db
      .updateTable("import_plans")
      .set({ status, error, updated_at: nowIso() })
      .where("id", "=", planId)
      .execute();
  }

  async #report(
    plan: JournaledDeletionPlan,
    status: "completed" | "needs_review",
    reason?: string
  ): Promise<DeletionExecutionReport> {
    const done = await this.db
      .selectFrom("file_operations")
      .select("source_path")
      .where("plan_id", "=", plan.id)
      .where("state", "=", "done")
      .execute();
    const recycled = new Set(done.flatMap((row) => (row.source_path ? [row.source_path] : [])));
    const unresolved =
      status === "needs_review"
        ? plan.files
            .filter(
              (file) =>
                file.action === "blocked_ambiguous" ||
                (file.action === "recycle" && !recycled.has(file.path))
            )
            .map((file) => file.path)
        : [];
    return {
      status,
      planId: plan.id,
      ...(reason ? { reason } : {}),
      recycledFiles: [...recycled],
      preservedSharedFiles: plan.files
        .filter((file) => file.action === "preserve_shared")
        .map((file) => file.path),
      unresolvedFiles: unresolved,
    };
  }
}
