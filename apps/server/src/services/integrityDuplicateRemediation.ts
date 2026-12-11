import { applicationMessage } from "@mediarr/contracts/api-messages";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import type { EffectBroker } from "@mediarr/effects";
import {
  mediaIntegritySourceSnapshot,
  MusicDedupExecutor,
  type MusicDedupPlanV1,
  type MusicDedupReport,
  type OwnershipGraph,
} from "@mediarr/storage";
import type { RegisteredRoot } from "@mediarr/workbench";
import type { IntegrityDuplicatePlanService } from "./integrityDuplicatePlans.js";
import { recordDuplicatePrivacy } from "./integrityDuplicatePrivacy.js";

const CORRELATION_PREFIX = "integrity-duplicate-remediation";

export interface IntegrityDuplicateRemediationView {
  id: string;
  parentPlanId: string;
  duplicateAssetId: string;
  revision: string;
  status: string;
  phase: "planned" | "placed_backup_retained" | "finalized" | "needs_review";
  sizeBytes: number;
  retainedBytes: number;
  reclaimedBytes: number;
  executable: boolean;
  reason: string | null;
}

/** Decoded-audio evidence selects candidates; only full-byte equality may authorize a filesystem effect. */
export class IntegrityDuplicateRemediationService {
  constructor(
    private readonly db: Db,
    private readonly roots: () => RegisteredRoot[],
    private readonly broker: EffectBroker,
    private readonly ownership: OwnershipGraph,
    private readonly reviewPlans: IntegrityDuplicatePlanService,
    private readonly authorizeVisibility: (evidence: unknown) => Promise<void> = async () => {}
  ) {}

  async list(parentPlanId: string): Promise<{ remediations: IntegrityDuplicateRemediationView[] }> {
    await this.reviewPlans.get(parentPlanId);
    const rows = await this.db
      .selectFrom("import_plans")
      .select(["id", "status", "plan", "correlation_id", "error"])
      .where("correlation_id", "like", `${CORRELATION_PREFIX}:${parentPlanId}:%`)
      .orderBy("created_at", "desc")
      .limit(50)
      .execute();
    return { remediations: await Promise.all(rows.map((row) => this.view(row))) };
  }

  async prepare(input: {
    parentPlanId: string;
    duplicateAssetId: string;
    correlationId: string;
  }): Promise<IntegrityDuplicateRemediationView> {
    const reviewed = await this.requireReadyReview(input.parentPlanId);
    if (input.duplicateAssetId === reviewed.canonicalAssetId) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.choose_a_non_canonical_duplicate_f60819710e"),
        400
      );
    }
    const duplicateAction = reviewed.actions.find(
      (action) => action.assetId === input.duplicateAssetId && action.kind === "review-for-recycle"
    );
    const canonicalAction = reviewed.actions.find(
      (action) => action.assetId === reviewed.canonicalAssetId && action.kind === "retain"
    );
    if (!duplicateAction || !canonicalAction) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_selected_entry_is_not_0940c03a42"),
        409
      );
    }
    if (
      !duplicateAction.locationAvailable ||
      !canonicalAction.locationAvailable ||
      !duplicateAction.rootId ||
      duplicateAction.rootId !== canonicalAction.rootId
    ) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.byte_remediation_requires_canonical_and_6c233b6ec2"),
        409
      );
    }
    const root = this.requireRoot(duplicateAction.rootId);
    const canonical = await this.requireAsset(reviewed.canonicalAssetId, root);
    const duplicate = await this.requireAsset(input.duplicateAssetId, root);
    const correlation = `${CORRELATION_PREFIX}:${input.parentPlanId}:${input.duplicateAssetId}:${input.correlationId}`;
    let plan: MusicDedupPlanV1;
    try {
      plan = await this.executor().createPlan({
        root: root.path,
        canonical,
        duplicate,
        correlationId: correlation,
      });
    } catch (error) {
      if (error instanceof AppError && (error.statusCode === 404 || error.statusCode === 403))
        throw error;
      throw this.conflict(error, "Cannot prove a safe byte-identical remediation plan.");
    }
    return this.view({
      id: plan.id,
      status: "planned",
      plan: JSON.stringify(plan),
      correlation_id: correlation,
      error: null,
    });
  }

  async execute(input: {
    parentPlanId: string;
    remediationId: string;
    revision: string;
  }): Promise<IntegrityDuplicateRemediationView> {
    await this.requireReadyReview(input.parentPlanId);
    const row = await this.requireRemediation(input.parentPlanId, input.remediationId);
    const plan = this.parsePlan(row.plan, row.id);
    await recordDuplicatePrivacy(this.db, this.roots(), {
      id: plan.id,
      correlationId: row.correlation_id ?? plan.id,
      plan,
    });
    this.requireRevision(plan, input.revision);
    const root = this.requireWritableRoot(plan);
    void root;
    const report = await this.executor().execute(plan.id, plan.revision);
    await this.authorizeVisibility(plan);
    if (report.status !== "completed") throw this.reportConflict(report);
    await this.refreshAsset(plan.canonical.assetId, plan.canonical.path);
    await this.refreshAsset(plan.duplicate.assetId, plan.duplicate.path);
    return this.currentView(row.id);
  }

  async finalize(input: {
    parentPlanId: string;
    remediationId: string;
    revision: string;
  }): Promise<IntegrityDuplicateRemediationView> {
    // Placement intentionally makes both reviewed assets share one physical file. The durable byte
    // journal, not the now-stale audio evidence, owns finalization.
    const row = await this.requireRemediation(input.parentPlanId, input.remediationId);
    const plan = this.parsePlan(row.plan, row.id);
    await recordDuplicatePrivacy(this.db, this.roots(), {
      id: plan.id,
      correlationId: row.correlation_id ?? plan.id,
      plan,
    });
    this.requireRevision(plan, input.revision);
    this.requireWritableRoot(plan);
    const expectedOwners = new Set([plan.canonical.assetId, plan.duplicate.assetId]);
    const report = await this.finalizationExecutor(expectedOwners).finalize(plan.id, plan.revision);
    await this.authorizeVisibility(plan);
    if (report.status !== "completed") throw this.reportConflict(report);
    return this.currentView(row.id);
  }

  async recoverLock(rootId: string): Promise<{ released: boolean; reason: string }> {
    return this.executor().recoverAbandonedLock(this.requireRoot(rootId).path);
  }

  private executor(): MusicDedupExecutor {
    return new MusicDedupExecutor(this.db, {
      onPersist: (exec, input) => recordDuplicatePrivacy(exec, this.roots(), input),
      authorizeWrite: async () => {
        const capability = await this.broker.require(
          "FILESYSTEM_DESTRUCTIVE",
          "integrity.duplicate-remediation"
        );
        await this.authorizeVisibility(null);
        return capability;
      },
      verifyOwnership: (assetId, filePath) => this.verifyOwnership(assetId, filePath),
    });
  }

  private finalizationExecutor(expectedOwners: ReadonlySet<string>): MusicDedupExecutor {
    return new MusicDedupExecutor(this.db, {
      onPersist: (exec, input) => recordDuplicatePrivacy(exec, this.roots(), input),
      authorizeWrite: async () => {
        const capability = await this.broker.require(
          "FILESYSTEM_DESTRUCTIVE",
          "integrity.duplicate-remediation"
        );
        await this.authorizeVisibility(null);
        return capability;
      },
      verifyOwnership: (assetId, filePath) =>
        this.verifyReviewedCoOwnership(assetId, filePath, expectedOwners),
    });
  }

  private async requireReadyReview(parentPlanId: string) {
    const plan = await this.reviewPlans.revalidate(parentPlanId);
    if (plan.status !== "ready_for_journal" || !plan.revalidation?.readyForJournal) {
      throw new AppError(
        ErrorCode.CONFLICT,
        plan.status === "stale"
          ? "The duplicate evidence is stale. Create and review a new evidence plan."
          : "Approve and revalidate the duplicate evidence before preparing remediation.",
        409
      );
    }
    return plan;
  }

  private requireRoot(rootId: string): RegisteredRoot {
    const root = this.roots().find(
      (candidate) => candidate.id === rootId && candidate.kind === "library"
    );
    if (!root)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_library_root_is_e93156e212"),
        409
      );
    return root;
  }

  private requireWritableRoot(plan: MusicDedupPlanV1): RegisteredRoot {
    const root = this.requireRootForPlan(plan);
    if (!root.writable) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_library_root_is_configured_0e3bb29908"),
        409
      );
    }
    return root;
  }

  private requireRootForPlan(plan: MusicDedupPlanV1): RegisteredRoot {
    const resolved = path.resolve(plan.root);
    const root = this.roots().find(
      (candidate) => candidate.kind === "library" && path.resolve(candidate.path) === resolved
    );
    if (!root)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_remediation_library_root_changed_4f267fe687"),
        409
      );
    return root;
  }

  private requireRevision(plan: MusicDedupPlanV1, revision: string): void {
    if (plan.revision !== revision) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_remediation_revision_changed_f72356b3b9"),
        409
      );
    }
  }

  private async requireAsset(assetId: string, root: RegisteredRoot) {
    const row = await this.db
      .selectFrom("file_assets")
      .select(["id", "path", "missing_since", "post_processing_until"])
      .where("id", "=", assetId)
      .executeTakeFirst();
    if (!row || row.missing_since) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_library_file_is_1424efb874"),
        409
      );
    }
    const absolute = path.resolve(row.path);
    const relative = path.relative(path.resolve(root.path), absolute);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_file_is_no_4018a3c691"),
        409
      );
    }
    if (this.hasActiveOrUnreadablePostProcessing(row.post_processing_until)) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_file_has_active_062d6db9b7"),
        409
      );
    }
    if (!(await this.verifyOwnership(row.id, absolute))) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.library_ownership_no_longer_matches_b85a90a8f5"),
        409
      );
    }
    return { assetId: row.id, path: absolute };
  }

  private async verifyOwnership(assetId: string, filePath: string): Promise<boolean> {
    const row = await this.currentAsset(assetId, filePath);
    if (!row) return false;
    const observed = await this.ownership.ownersOfPath(filePath);
    if (!observed || observed.owners.length !== 1) return false;
    const owner = observed.owners[0]!;
    return owner.ownerKind === "library" && owner.ownerRef === assetId;
  }

  private async verifyReviewedCoOwnership(
    assetId: string,
    filePath: string,
    expectedOwners: ReadonlySet<string>
  ): Promise<boolean> {
    const row = await this.currentAsset(assetId, filePath);
    if (!row || !expectedOwners.has(assetId)) return false;
    const observed = await this.ownership.ownersOfPath(filePath);
    if (!observed || observed.owners.length !== expectedOwners.size) return false;
    const refs = new Set<string>();
    for (const owner of observed.owners) {
      if (owner.ownerKind !== "library" || !expectedOwners.has(owner.ownerRef)) return false;
      refs.add(owner.ownerRef);
    }
    return refs.size === expectedOwners.size && [...expectedOwners].every((ref) => refs.has(ref));
  }

  private async currentAsset(assetId: string, filePath: string) {
    const row = await this.db
      .selectFrom("file_assets")
      .select(["path", "missing_since", "post_processing_until"])
      .where("id", "=", assetId)
      .executeTakeFirst();
    if (!row || row.missing_since || path.resolve(row.path) !== path.resolve(filePath)) return null;
    if (this.hasActiveOrUnreadablePostProcessing(row.post_processing_until)) return null;
    return row;
  }

  private hasActiveOrUnreadablePostProcessing(value: string | null): boolean {
    if (!value) return false;
    const until = Date.parse(value);
    return !Number.isFinite(until) || until > Date.now();
  }

  private async refreshAsset(assetId: string, filePath: string): Promise<void> {
    const source = await mediaIntegritySourceSnapshot(filePath);
    const now = nowIso();
    await this.db
      .updateTable("file_assets")
      .set({
        size_bytes: source.sizeBytes,
        mtime: source.mtime,
        device_id: source.deviceId,
        inode: source.inode,
        link_count: source.linkCount,
        quick_hash: source.quickHash,
        verified_at: now,
        updated_at: now,
      })
      .where("id", "=", assetId)
      .where("path", "=", filePath)
      .execute();
    await this.ownership.ingestLibraryFile(assetId, filePath, {
      deviceId: source.deviceId,
      inode: source.inode,
      sizeBytes: source.sizeBytes,
      linkCount: source.linkCount,
      mtime: source.mtime,
    });
  }

  private async requireRemediation(parentPlanId: string, remediationId: string) {
    const row = await this.db
      .selectFrom("import_plans")
      .select(["id", "status", "plan", "correlation_id", "error"])
      .where("id", "=", remediationId)
      .executeTakeFirst();
    if (!row || !row.correlation_id?.startsWith(`${CORRELATION_PREFIX}:${parentPlanId}:`)) {
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.byte_remediation_plan_was_not_565a3f80a8"),
        404
      );
    }
    this.parsePlan(row.plan, row.id);
    await this.authorizeVisibility(this.parsePlan(row.plan, row.id));
    return row;
  }

  private parsePlan(raw: string, id: string): MusicDedupPlanV1 {
    try {
      const plan = JSON.parse(raw) as MusicDedupPlanV1;
      if (plan.kind === "music-dedup" && plan.version === 1 && plan.id === id) return plan;
    } catch {
      // Deliberately withhold stored paths and plan content.
    }
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.byte_remediation_journal_is_unreadable_12dd01172e"),
      409
    );
  }

  private async currentView(id: string): Promise<IntegrityDuplicateRemediationView> {
    const row = await this.db
      .selectFrom("import_plans")
      .select(["id", "status", "plan", "correlation_id", "error"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return this.view(row);
  }

  private async view(row: {
    id: string;
    status: string;
    plan: string;
    correlation_id: string | null;
    error: string | null;
  }): Promise<IntegrityDuplicateRemediationView> {
    const plan = this.parsePlan(row.plan, row.id);
    await this.authorizeVisibility(plan);
    const correlation = parseCorrelation(row.correlation_id);
    if (!correlation)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.byte_remediation_correlation_is_unreadable_8b28938895"),
        409
      );
    const final = await this.db
      .selectFrom("import_plans")
      .select(["status", "error"])
      .where("id", "=", `${row.id}:finalize`)
      .executeTakeFirst();
    const backup = await lstat(plan.backupPath, { bigint: true }).catch(() => null);
    const finalized = final?.status === "completed";
    const needsReview = row.status === "needs_review" || final?.status === "needs_review";
    const root = this.roots().find(
      (candidate) =>
        candidate.kind === "library" && path.resolve(candidate.path) === path.resolve(plan.root)
    );
    return {
      id: row.id,
      parentPlanId: correlation.parentPlanId,
      duplicateAssetId: correlation.duplicateAssetId,
      revision: plan.revision,
      status: row.status,
      phase: needsReview
        ? "needs_review"
        : finalized
          ? "finalized"
          : row.status === "completed"
            ? "placed_backup_retained"
            : "planned",
      sizeBytes: plan.duplicate.identity.sizeBytes,
      retainedBytes: backup?.isFile() ? Number(backup.size) : 0,
      reclaimedBytes: finalized ? plan.duplicate.identity.sizeBytes : 0,
      executable: root?.writable === true,
      reason: final?.error ?? row.error,
    };
  }

  private conflict(error: unknown, fallback: string): AppError {
    return new AppError(ErrorCode.CONFLICT, error instanceof Error ? error.message : fallback, 409);
  }

  private reportConflict(report: MusicDedupReport): AppError {
    return new AppError(
      ErrorCode.CONFLICT,
      report.reason ?? "Byte remediation stopped for operator review.",
      409
    );
  }
}

function parseCorrelation(
  value: string | null
): { parentPlanId: string; duplicateAssetId: string } | null {
  if (!value) return null;
  const parts = value.split(":");
  if (parts.length < 4 || parts[0] !== CORRELATION_PREFIX) return null;
  const parentPlanId = parts[1];
  const duplicateAssetId = parts[2];
  return parentPlanId && duplicateAssetId ? { parentPlanId, duplicateAssetId } : null;
}
