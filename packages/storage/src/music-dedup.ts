import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { lstatSync, renameSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  nowIso,
  type Db,
  type FileOperationKind,
  type OwnershipOwnerKind,
} from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  lstatSourceIdentity,
  sameSourceObject,
  sourceContentSnapshot,
  type SourceObjectIdentity,
} from "./fsops.js";

export interface MusicDedupFile {
  assetId: string;
  path: string;
  /** Version-1 plans predate owner kinds and are always library-owned. */
  ownerKind?: Extract<OwnershipOwnerKind, "library" | "torrent">;
}
export interface MusicDedupSnapshot extends MusicDedupFile {
  identity: MusicDedupIdentity;
}
export interface MusicDedupIdentity extends SourceObjectIdentity {
  mode: number;
  uid: string;
  gid: string;
}
export interface MusicDedupPlanV1 {
  kind: "music-dedup";
  version: 1;
  id: string;
  root: string;
  canonical: MusicDedupSnapshot;
  duplicate: MusicDedupSnapshot;
  sha256: string;
  stagePath: string;
  backupPath: string;
  revision: string;
}
export interface MusicDedupPlanV2 {
  kind: "music-dedup";
  version: 2;
  id: string;
  canonicalRoot: string;
  duplicateRoot: string;
  canonical: MusicDedupSnapshot;
  duplicate: MusicDedupSnapshot;
  sha256: string;
  stagePath: string;
  backupPath: string;
  revision: string;
}
export type MusicDedupPlan = MusicDedupPlanV1 | MusicDedupPlanV2;
export interface MusicDedupReport {
  status: "completed" | "needs_review";
  planId: string;
  backupPath: string;
  retainedBytes: number;
  reclaimedBytes: number;
  reason?: string;
}
export interface MusicDedupOptions {
  /** Obtain a fresh destructive capability before EACH filesystem mutation. */
  authorizeWrite: () => Promise<EffectCapability | null>;
  /** Transactional audit provenance only; called before persisting journal intent or any media effect. */
  onPersist?: (
    db: Db,
    input: { id: string; correlationId: string; plan: unknown }
  ) => Promise<void>;
  verifyOwnership?: (
    assetId: string,
    filePath: string,
    ownerKind: Extract<OwnershipOwnerKind, "library" | "torrent">
  ) => Promise<boolean>;
  /** Test-only process-crash seam, after syscall and before journal acknowledgement. */
  failpoint?: (step: "stage" | "backup" | "replace" | "finalize") => void;
}

/** A retained byte-identical original makes the alias replacement recoverable. Finalization is a
 * separate reviewed journal operation: until it succeeds, no disk-space saving is claimed. */
export class MusicDedupExecutor {
  constructor(
    private readonly db: Db,
    private readonly options: MusicDedupOptions
  ) {}

  async createPlan(input: {
    root: string;
    canonical: MusicDedupFile;
    duplicate: MusicDedupFile;
    correlationId: string;
  }): Promise<MusicDedupPlanV1> {
    const root = path.resolve(input.root);
    const canonicalPath = path.resolve(input.canonical.path);
    const duplicatePath = path.resolve(input.duplicate.path);
    if (canonicalPath === duplicatePath) throw new Error("Choose two different library paths");
    await containedRegular(root, canonicalPath);
    await containedRegular(root, duplicatePath);
    await this.owned(input.canonical);
    await this.owned(input.duplicate);
    const canonical = await reviewedFile(canonicalPath);
    const duplicate = await reviewedFile(duplicatePath);
    if (!sameAccess(canonical.identity, duplicate.identity))
      throw new Error(
        "Files have different permissions or owners; hardlink replacement would change access"
      );
    if (canonical.identity.deviceId !== duplicate.identity.deviceId)
      throw new Error("Hardlinks require the same filesystem");
    if (canonical.identity.inode === duplicate.identity.inode)
      throw new Error("These paths already share one physical file");
    if (Number((await fs.lstat(duplicatePath, { bigint: true })).nlink) !== 1)
      throw new Error("Duplicate already has other hardlink owners");
    if (canonical.sha256 !== duplicate.sha256)
      throw new Error(
        "Files are not byte-identical; audio similarity cannot authorize replacement"
      );
    const id = randomUUID();
    const payload = {
      kind: "music-dedup" as const,
      version: 1 as const,
      id,
      root,
      canonical: { ...input.canonical, path: canonicalPath, identity: canonical.identity },
      duplicate: { ...input.duplicate, path: duplicatePath, identity: duplicate.identity },
      sha256: canonical.sha256,
      stagePath: path.join(path.dirname(duplicatePath), `.mediarr-dedup-${id}.stage`),
      backupPath: path.join(path.dirname(duplicatePath), `.mediarr-dedup-${id}.backup`),
    };
    const plan: MusicDedupPlanV1 = { ...payload, revision: digest(payload) };
    await this.persist(plan.id, plan, input.correlationId, [
      ["hardlink", plan.canonical.path, plan.stagePath],
      ["hardlink", plan.duplicate.path, plan.backupPath],
      ["place", plan.stagePath, plan.duplicate.path],
    ]);
    return plan;
  }

  /** Version 2 keeps the read-only canonical source and writable duplicate target under separate,
   * independently reviewed roots. All stage/backup mutations remain inside the duplicate root. */
  async createCrossRootPlan(input: {
    canonicalRoot: string;
    duplicateRoot: string;
    canonical: MusicDedupFile;
    duplicate: MusicDedupFile;
    correlationId: string;
  }): Promise<MusicDedupPlanV2> {
    const canonicalRoot = path.resolve(input.canonicalRoot);
    const duplicateRoot = path.resolve(input.duplicateRoot);
    const canonicalPath = path.resolve(input.canonical.path);
    const duplicatePath = path.resolve(input.duplicate.path);
    if (canonicalPath === duplicatePath) throw new Error("Choose two different managed paths");
    await containedRegular(canonicalRoot, canonicalPath);
    await containedRegular(duplicateRoot, duplicatePath);
    await this.owned(input.canonical);
    await this.owned(input.duplicate);
    const canonical = await reviewedFile(canonicalPath);
    const duplicate = await reviewedFile(duplicatePath);
    if (!sameAccess(canonical.identity, duplicate.identity))
      throw new Error(
        "Files have different permissions or owners; hardlink replacement would change access"
      );
    if (canonical.identity.deviceId !== duplicate.identity.deviceId)
      throw new Error("Hardlinks require the same filesystem");
    if (canonical.identity.inode === duplicate.identity.inode)
      throw new Error("These paths already share one physical file");
    const [canonicalLinks, duplicateLinks] = await Promise.all([
      linkCount(canonicalPath),
      linkCount(duplicatePath),
    ]);
    if (canonicalLinks !== 1 || duplicateLinks !== 1)
      throw new Error("Cross-root repair requires exclusive physical-file ownership");
    if (canonical.sha256 !== duplicate.sha256)
      throw new Error("Files are not byte-identical; matching names and sizes are only evidence");
    const id = randomUUID();
    const payload = {
      kind: "music-dedup" as const,
      version: 2 as const,
      id,
      canonicalRoot,
      duplicateRoot,
      canonical: {
        ...input.canonical,
        ownerKind: input.canonical.ownerKind ?? "torrent",
        path: canonicalPath,
        identity: canonical.identity,
      },
      duplicate: {
        ...input.duplicate,
        ownerKind: input.duplicate.ownerKind ?? "library",
        path: duplicatePath,
        identity: duplicate.identity,
      },
      sha256: canonical.sha256,
      stagePath: path.join(path.dirname(duplicatePath), `.mediarr-dedup-${id}.stage`),
      backupPath: path.join(path.dirname(duplicatePath), `.mediarr-dedup-${id}.backup`),
    };
    const plan: MusicDedupPlanV2 = { ...payload, revision: digest(payload) };
    await this.persist(plan.id, plan, input.correlationId, [
      ["hardlink", plan.canonical.path, plan.stagePath],
      ["hardlink", plan.duplicate.path, plan.backupPath],
      ["place", plan.stagePath, plan.duplicate.path],
    ]);
    return plan;
  }

  execute(planId: string, expectedRevision: string): Promise<MusicDedupReport> {
    return (async () => {
      const plan = await this.load(planId, expectedRevision);
      const lock = await this.acquireRoot(plan);
      if (!lock)
        return this.failed(
          plan,
          new Error(
            "Deduplication target root is locked by another operation; an interrupted owner requires explicit recovery"
          ),
          false
        );
      try {
        await this.paths(plan);
        await this.owned(plan.canonical);
        await this.owned(plan.duplicate);
        await this.verify(plan.canonical.path, plan.canonical.identity, plan.sha256);
        const current = await lstatSourceIdentity(plan.duplicate.path);
        if (sameSourceObject(current, plan.canonical.identity)) {
          // A crash after rename can leave the journal unfinished. Physical evidence, not the
          // journal flag alone, proves the intended alias; no unrelated occupant is overwritten.
          await this.verify(plan.duplicate.path, plan.canonical.identity, plan.sha256);
          const backup = await fs.lstat(plan.backupPath).catch(() => null);
          if (backup) await this.verify(plan.backupPath, plan.duplicate.identity, plan.sha256);
          else if (!(await this.finalized(plan)))
            throw new Error("Original backup is missing without a completed finalization journal");
          if (await fs.lstat(plan.stagePath).catch(() => null))
            throw new Error("Unexpected stage remains after alias placement");
          if (plan.version === 2) {
            if ((await linkCount(plan.canonical.path)) !== 2)
              throw new Error("Canonical source acquired an unreviewed hardlink owner");
            if (backup && (await linkCount(plan.backupPath)) !== 1)
              throw new Error("Backup acquired an unreviewed hardlink owner");
          }
          await this.complete(plan.id);
          return this.report(plan, !backup);
        }
        await this.verify(plan.duplicate.path, plan.duplicate.identity, plan.sha256);
        const backupExists = await fs.lstat(plan.backupPath).catch(() => null);
        const stageExists = await fs.lstat(plan.stagePath).catch(() => null);
        if (plan.version === 2) {
          if ((await linkCount(plan.canonical.path)) !== (stageExists ? 2 : 1))
            throw new Error("Canonical source acquired an unreviewed hardlink owner");
          if ((await linkCount(plan.duplicate.path)) !== (backupExists ? 2 : 1))
            throw new Error("Duplicate acquired an unreviewed hardlink owner");
        } else {
          const expectedLinks = backupExists ? 2 : 1;
          if ((await linkCount(plan.duplicate.path)) !== expectedLinks)
            throw new Error("Duplicate acquired an unreviewed hardlink owner");
        }
        if (backupExists) await this.verify(plan.backupPath, plan.duplicate.identity, plan.sha256);
        await this.start(plan.id);
        await this.link(
          plan,
          0,
          plan.canonical.path,
          plan.stagePath,
          plan.canonical.identity,
          "stage"
        );
        await this.link(
          plan,
          1,
          plan.duplicate.path,
          plan.backupPath,
          plan.duplicate.identity,
          "backup"
        );
        // S20 — journal intent and capability come FIRST: awaiting the broker (or a journal
        // write) between the final verification and the replacing rename would widen the window
        // in which the duplicate path could change after it was proven.
        await this.beginStep(plan.id, 2);
        const consumptionWitness = consumeWitness(plan);
        await this.authorize();
        await this.paths(plan);
        await this.verify(plan.canonical.path, plan.canonical.identity, plan.sha256);
        await this.verify(plan.stagePath, plan.canonical.identity, plan.sha256);
        await this.verify(plan.backupPath, plan.duplicate.identity, plan.sha256);
        await this.owned(plan.canonical);
        await this.owned(plan.duplicate);
        if (plan.version === 2 && (await linkCount(plan.canonical.path)) !== 2)
          throw new Error("Canonical ownership changed before replacement");
        // The replaced name is proven last, immediately before the rename that replaces it.
        await this.verify(plan.duplicate.path, plan.duplicate.identity, plan.sha256);
        if ((await linkCount(plan.duplicate.path)) !== 2)
          throw new Error("Duplicate ownership changed before replacement");
        // Hashing/ownership reads above may yield while operator scope is revoked. Re-authorize
        // after them, then bridge that await with unchanged nanosecond content/access and parent
        // witnesses. No asynchronous work may separate the final witness from the syscall.
        await this.authorize();
        if (JSON.stringify(consumeWitness(plan)) !== JSON.stringify(consumptionWitness))
          throw new Error("Reviewed source or parent changed during final authorization");
        renameSync(plan.stagePath, plan.duplicate.path);
        this.options.failpoint?.("replace");
        await this.verify(plan.duplicate.path, plan.canonical.identity, plan.sha256);
        if (plan.version === 2 && (await linkCount(plan.canonical.path)) !== 2)
          throw new Error("Canonical ownership changed during replacement");
        await this.complete(plan.id);
        return this.report(plan, false);
      } catch (error) {
        return await this.failed(plan, error);
      } finally {
        await this.releaseRoot(lock);
      }
    })();
  }

  /** Explicitly finalize the reviewed replacement. Does not use time-based generic recycle purge. */
  finalize(planId: string, expectedRevision: string): Promise<MusicDedupReport> {
    return (async () => {
      const plan = await this.load(planId, expectedRevision);
      const finalId = `${plan.id}:finalize`;
      const lock = await this.acquireRoot(plan);
      if (!lock)
        return this.failed(
          plan,
          new Error(
            "Deduplication target root is locked by another operation; an interrupted owner requires explicit recovery"
          ),
          false
        );
      try {
        await this.paths(plan);
        await this.owned(plan.canonical);
        await this.owned(plan.duplicate);
        await this.verify(plan.canonical.path, plan.canonical.identity, plan.sha256);
        await this.verify(plan.duplicate.path, plan.canonical.identity, plan.sha256);
        if (plan.version === 2 && (await linkCount(plan.canonical.path)) !== 2)
          throw new Error("Canonical source acquired an unreviewed hardlink owner");
        const applied = await this.db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", plan.id)
          .executeTakeFirstOrThrow();
        if (applied.status !== "completed")
          throw new Error("Alias placement must finish before finalization");
        let journal = await this.db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", finalId)
          .executeTakeFirst();
        if (!journal) {
          await this.verify(plan.backupPath, plan.duplicate.identity, plan.sha256);
          await this.persist(
            finalId,
            { kind: "music-dedup-finalize", parentId: plan.id, revision: plan.revision },
            plan.id,
            [["unlink", plan.backupPath, null]]
          );
          journal = await this.db
            .selectFrom("import_plans")
            .selectAll()
            .where("id", "=", finalId)
            .executeTakeFirstOrThrow();
        }
        const expectedFinalPlan = JSON.stringify({
          kind: "music-dedup-finalize",
          parentId: plan.id,
          revision: plan.revision,
        });
        const finalSteps = await this.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", finalId)
          .execute();
        if (
          journal.op_count !== 1 ||
          journal.plan !== expectedFinalPlan ||
          finalSteps.length !== 1 ||
          finalSteps[0]!.step_index !== 0 ||
          finalSteps[0]!.kind !== "unlink" ||
          finalSteps[0]!.source_path !== plan.backupPath ||
          finalSteps[0]!.target_path !== null ||
          finalSteps[0]!.expected !== expectedFinalPlan
        )
          throw new Error("Finalization journal is incomplete");
        const backup = await fs.lstat(plan.backupPath).catch(() => null);
        if (backup) {
          await this.verify(plan.backupPath, plan.duplicate.identity, plan.sha256);
          if (Number((await fs.lstat(plan.backupPath, { bigint: true })).nlink) !== 1)
            throw new Error("Backup has an unreviewed additional owner");
          await this.beginStep(finalId, 0);
          await this.authorize();
          await fs.unlink(plan.backupPath);
          this.options.failpoint?.("finalize");
        } else {
          const step = await this.db
            .selectFrom("file_operations")
            .select("state")
            .where("plan_id", "=", finalId)
            .executeTakeFirstOrThrow();
          if (!["in_progress", "done"].includes(step.state))
            throw new Error("Backup disappeared before finalization started");
        }
        await this.complete(finalId);
        return this.report(plan, true);
      } catch (error) {
        await this.db
          .updateTable("import_plans")
          .set({
            status: "needs_review",
            updated_at: nowIso(),
            error: error instanceof Error ? error.message : "Finalization failed",
          })
          .where("id", "=", finalId)
          .where("status", "!=", "completed")
          .execute();
        return await this.failed(plan, error, false);
      } finally {
        await this.releaseRoot(lock);
      }
    })();
  }

  /** Durable cross-process exclusion. A process death deliberately leaves the lock intact: a new
   * worker must never steal it merely because a job lease expired while the old process may still
   * be hashing/writing. Recovery requires verifying that the recorded owner cannot still run.
   * Normal errors release only this invocation's unpredictable token; cancellation must also be
   * checked by authorizeWrite immediately before every syscall. */
  private async acquireRoot(plan: MusicDedupPlan): Promise<{ key: string; token: string } | null> {
    const key = rootLockKey(plan.version === 1 ? plan.root : plan.duplicateRoot);
    const token = JSON.stringify({
      token: randomUUID(),
      planId: plan.id,
      acquiredAt: nowIso(),
      hostname: os.hostname(),
      pid: process.pid,
      processNamespace: await processNamespace(),
    });
    const inserted = await this.db
      .insertInto("app_settings")
      .values({ key, value: token, updated_at: nowIso() })
      .onConflict((conflict) => conflict.column("key").doNothing())
      .returning("key")
      .executeTakeFirst();
    return inserted ? { key, token } : null;
  }

  /** Explicit operator recovery only. Never infer process death from elapsed wall time or a job
   * lease. PID namespaces distinguish containers on Linux even if they share a hostname and DB.
   * Older records without local-owner proof remain locked for manual investigation. */
  async recoverAbandonedLock(root: string): Promise<{ released: boolean; reason: string }> {
    const key = rootLockKey(root);
    const row = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", key)
      .executeTakeFirst();
    if (!row) return { released: false, reason: "No deduplication lock exists for this root" };
    let owner: { token?: unknown; hostname?: unknown; pid?: unknown; processNamespace?: unknown };
    try {
      owner = JSON.parse(row.value) as typeof owner;
    } catch {
      return { released: false, reason: "Lock owner record cannot be verified" };
    }
    if (
      !owner ||
      typeof owner !== "object" ||
      typeof owner.token !== "string" ||
      !owner.token ||
      owner.hostname !== os.hostname() ||
      owner.processNamespace !== (await processNamespace())
    )
      return {
        released: false,
        reason: "Lock owner is foreign or lacks matching host and process namespace evidence",
      };
    if (
      typeof owner.pid !== "number" ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      owner.pid === process.pid
    )
      return {
        released: false,
        reason: "Lock owner PID is invalid or belongs to this running process",
      };
    try {
      process.kill(owner.pid, 0);
      return { released: false, reason: "Lock owner process is still running" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH")
        return { released: false, reason: "Lock owner process death cannot be proven" };
    }
    const deleted = await this.db
      .deleteFrom("app_settings")
      .where("key", "=", key)
      .where("value", "=", row.value)
      .returning("key")
      .executeTakeFirst();
    return deleted
      ? {
          released: true,
          reason: "Verified abandoned local-process lock released; retry the reviewed operation",
        }
      : { released: false, reason: "Lock changed during recovery; nothing was released" };
  }
  private async releaseRoot(lock: { key: string; token: string }): Promise<void> {
    await this.db
      .deleteFrom("app_settings")
      .where("key", "=", lock.key)
      .where("value", "=", lock.token)
      .execute();
  }

  private async paths(plan: MusicDedupPlan): Promise<void> {
    if (plan.version === 1) {
      for (const file of [
        plan.canonical.path,
        plan.duplicate.path,
        plan.stagePath,
        plan.backupPath,
      ])
        await containedRegular(plan.root, file, true);
      return;
    }
    await containedRegular(plan.canonicalRoot, plan.canonical.path);
    for (const file of [plan.duplicate.path, plan.stagePath, plan.backupPath])
      await containedRegular(plan.duplicateRoot, file, true);
  }
  private async owned(file: MusicDedupFile): Promise<void> {
    if (
      this.options.verifyOwnership &&
      !(await this.options.verifyOwnership(file.assetId, file.path, file.ownerKind ?? "library"))
    )
      throw new Error("Ownership no longer matches the reviewed file");
  }
  private async verify(file: string, identity: MusicDedupIdentity, sha256: string): Promise<void> {
    if (!sameAccess(await fileIdentity(file), identity))
      throw new Error("Reviewed file permissions or ownership have changed");
    if ((await sourceContentSnapshot(file, identity)).sha256 !== sha256)
      throw new Error("Reviewed file content has changed");
    if (!sameAccess(await fileIdentity(file), identity))
      throw new Error("Reviewed file permissions or ownership have changed");
  }
  private async authorize(): Promise<void> {
    assertCapability(
      await this.options.authorizeWrite(),
      "FILESYSTEM_DESTRUCTIVE",
      "music deduplication"
    );
  }
  private async link(
    plan: MusicDedupPlan,
    step: number,
    source: string,
    target: string,
    identity: MusicDedupIdentity,
    label: "stage" | "backup"
  ): Promise<void> {
    await this.paths(plan);
    await this.verify(source, identity, plan.sha256);
    if (await fs.lstat(target).catch(() => null)) await this.verify(target, identity, plan.sha256);
    else {
      await this.beginStep(plan.id, step);
      await this.authorize();
      await fs.link(source, target);
      this.options.failpoint?.(label);
      await this.verify(target, identity, plan.sha256);
    }
    await this.db
      .updateTable("file_operations")
      .set({ state: "done", finished_at: nowIso() })
      .where("plan_id", "=", plan.id)
      .where("step_index", "=", step)
      .execute();
  }
  private async persist(
    id: string,
    plan: unknown,
    correlationId: string,
    steps: [FileOperationKind, string, string | null][]
  ): Promise<void> {
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      await this.options.onPersist?.(trx, { id, correlationId, plan });
      await trx
        .insertInto("import_plans")
        .values({
          id,
          status: "planned",
          plan: JSON.stringify(plan),
          correlation_id: correlationId,
          created_at: now,
          updated_at: now,
          completed_at: null,
          error: null,
          op_count: steps.length,
        })
        .execute();
      for (const [index, [kind, source, target]] of steps.entries())
        await trx
          .insertInto("file_operations")
          .values({
            id: randomUUID(),
            plan_id: id,
            step_index: index,
            kind,
            source_path: source,
            target_path: target,
            expected: JSON.stringify(plan),
            state: "pending",
            attempt: 0,
            started_at: null,
            finished_at: null,
            error: null,
          })
          .execute();
    });
  }
  private async load(id: string, revision: string): Promise<MusicDedupPlan> {
    const row = await this.db
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const plan = JSON.parse(row.plan) as MusicDedupPlan;
    if (!validPlanShape(plan, id))
      throw new Error("Deduplication plan is invalid or its revision has changed");
    const { revision: saved, ...payload } = plan;
    if (row.op_count !== 3 || saved !== revision || saved !== digest(payload))
      throw new Error("Deduplication plan is invalid or its revision has changed");
    const ops = await this.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", id)
      .orderBy("step_index")
      .execute();
    const expectedSteps: [FileOperationKind, string, string][] = [
      ["hardlink", plan.canonical.path, plan.stagePath],
      ["hardlink", plan.duplicate.path, plan.backupPath],
      ["place", plan.stagePath, plan.duplicate.path],
    ];
    if (
      ops.length !== 3 ||
      ops.some(
        (op, i) =>
          op.step_index !== i ||
          op.expected !== row.plan ||
          op.kind !== expectedSteps[i]![0] ||
          op.source_path !== expectedSteps[i]![1] ||
          op.target_path !== expectedSteps[i]![2]
      )
    )
      throw new Error("Deduplication journal is incomplete");
    return plan;
  }
  private async start(id: string): Promise<void> {
    await this.db
      .updateTable("import_plans")
      .set({ status: "executing", updated_at: nowIso(), error: null })
      .where("id", "=", id)
      .execute();
  }
  private async beginStep(id: string, index: number): Promise<void> {
    await this.db
      .updateTable("file_operations")
      .set({ state: "in_progress", started_at: nowIso() })
      .where("plan_id", "=", id)
      .where("step_index", "=", index)
      .execute();
  }
  private async complete(id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("file_operations")
        .set({ state: "done", finished_at: nowIso(), error: null })
        .where("plan_id", "=", id)
        .execute();
      await trx
        .updateTable("import_plans")
        .set({ status: "completed", completed_at: nowIso(), updated_at: nowIso(), error: null })
        .where("id", "=", id)
        .execute();
    });
  }
  private async finalized(plan: MusicDedupPlan): Promise<boolean> {
    return (
      (
        await this.db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", `${plan.id}:finalize`)
          .executeTakeFirst()
      )?.status === "completed"
    );
  }
  private report(plan: MusicDedupPlan, finalized: boolean): MusicDedupReport {
    return {
      status: "completed",
      planId: plan.id,
      backupPath: plan.backupPath,
      retainedBytes: finalized ? 0 : plan.duplicate.identity.sizeBytes,
      reclaimedBytes: finalized ? plan.duplicate.identity.sizeBytes : 0,
    };
  }
  private async failed(
    plan: MusicDedupPlan,
    error: unknown,
    mark = true
  ): Promise<MusicDedupReport> {
    const reason = error instanceof Error ? error.message : "Deduplication failed";
    if (mark)
      await this.db
        .updateTable("import_plans")
        .set({ status: "needs_review", updated_at: nowIso(), error: reason })
        .where("id", "=", plan.id)
        .execute();
    const backup = await lstatSourceIdentity(plan.backupPath).catch(() => null);
    return {
      ...this.report(plan, false),
      retainedBytes:
        backup && sameSourceObject(backup, plan.duplicate.identity) ? backup.sizeBytes : 0,
      status: "needs_review",
      reason,
    };
  }
}

function validPlanShape(value: unknown, id: string): value is MusicDedupPlan {
  if (!value || typeof value !== "object") return false;
  const plan = value as Record<string, unknown>;
  if (
    plan.kind !== "music-dedup" ||
    (plan.version !== 1 && plan.version !== 2) ||
    plan.id !== id ||
    typeof plan.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(plan.sha256) ||
    typeof plan.stagePath !== "string" ||
    typeof plan.backupPath !== "string" ||
    typeof plan.revision !== "string" ||
    !validSnapshot(plan.canonical) ||
    !validSnapshot(plan.duplicate)
  )
    return false;
  if (plan.version === 1) return typeof plan.root === "string";
  return (
    typeof plan.canonicalRoot === "string" &&
    typeof plan.duplicateRoot === "string" &&
    (plan.canonical as MusicDedupSnapshot).ownerKind === "torrent" &&
    (plan.duplicate as MusicDedupSnapshot).ownerKind === "library"
  );
}

function validSnapshot(value: unknown): value is MusicDedupSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Record<string, unknown>;
  if (
    typeof snapshot.assetId !== "string" ||
    !snapshot.assetId ||
    typeof snapshot.path !== "string" ||
    !snapshot.path ||
    !snapshot.identity ||
    typeof snapshot.identity !== "object"
  )
    return false;
  const identity = snapshot.identity as Record<string, unknown>;
  return (
    typeof identity.deviceId === "string" &&
    typeof identity.inode === "string" &&
    identity.type === "file" &&
    typeof identity.sizeBytes === "number" &&
    Number.isSafeInteger(identity.sizeBytes) &&
    identity.sizeBytes >= 0 &&
    typeof identity.mode === "number" &&
    typeof identity.uid === "string" &&
    typeof identity.gid === "string"
  );
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sameAccess(a: MusicDedupIdentity, b: MusicDedupIdentity): boolean {
  return a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;
}
async function fileIdentity(file: string): Promise<MusicDedupIdentity> {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile()) throw new Error("Deduplication requires a regular file");
  return {
    deviceId: String(stat.dev),
    inode: String(stat.ino),
    type: "file",
    sizeBytes: Number(stat.size),
    mode: Number(stat.mode & 0o7777n),
    uid: String(stat.uid),
    gid: String(stat.gid),
  };
}
async function reviewedFile(
  file: string
): Promise<{ identity: MusicDedupIdentity; sha256: string }> {
  const identity = await fileIdentity(file);
  const snapshot = await sourceContentSnapshot(file, identity);
  if (!sameAccess(identity, await fileIdentity(file)))
    throw new Error("File permissions or ownership changed while reviewing");
  return { identity, sha256: snapshot.sha256 };
}

async function linkCount(file: string): Promise<number> {
  return Number((await fs.lstat(file, { bigint: true })).nlink);
}

function rootLockKey(root: string): string {
  const resolved = path.resolve(root);
  return `music.dedup.lock:${digest(process.platform === "win32" ? resolved.toLowerCase() : resolved)}`;
}
async function processNamespace(): Promise<string> {
  return process.platform === "linux"
    ? fs.readlink("/proc/self/ns/pid")
    : `${process.platform}:global-process-ids`;
}

/** Reject every symlink component, including the managed root. Read-only; never probes by writing. */
async function containedRegular(
  root: string,
  file: string,
  allowMissingLeaf = false
): Promise<void> {
  const relative = path.relative(root, file);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error("File lies outside the managed music root");
  const parsed = path.parse(file);
  let current = parsed.root;
  const parts = file.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (
        allowMissingLeaf &&
        i === parts.length - 1 &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error("Symlink paths are not eligible for deduplication");
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())
      throw new Error("Deduplication requires regular files in real directories");
  }
}

/** Small synchronous admission witness, not a second file-content read. */
function consumeWitness(plan: MusicDedupPlan): Array<Record<string, string>> {
  const files = [plan.canonical.path, plan.duplicate.path, plan.stagePath, plan.backupPath];
  const parents = new Set<string>();
  for (const file of files) {
    let parent = path.dirname(path.resolve(file));
    for (;;) {
      parents.add(parent);
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  const result: Array<Record<string, string>> = [];
  for (const parent of [...parents].sort()) {
    const stat = lstatSync(parent, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error("Reviewed parent is no longer a real directory");
    result.push({
      path: parent,
      kind: "directory",
      device: String(stat.dev),
      inode: String(stat.ino),
      mode: String(stat.mode),
      uid: String(stat.uid),
      gid: String(stat.gid),
    });
  }
  for (const file of files) {
    const stat = lstatSync(file, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error("Reviewed source is no longer a regular file");
    result.push({
      path: file,
      kind: "file",
      device: String(stat.dev),
      inode: String(stat.ino),
      size: String(stat.size),
      links: String(stat.nlink),
      mode: String(stat.mode),
      uid: String(stat.uid),
      gid: String(stat.gid),
      mtime: String(stat.mtimeNs),
      ctime: String(stat.ctimeNs),
    });
  }
  return result;
}
