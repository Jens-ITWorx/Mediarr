import type { Db } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";
import { ImportExecutor, planImport, reconcileImportedFiles } from "@mediarr/storage";
import { policyFor, type ImportStrategy } from "./planner.js";
import {
  WorkbenchPlanStore,
  type PlanConflict,
  type StoredPlan,
  type StoredPlanItem,
} from "./plan-store.js";

/**
 * Execution of a REVIEWED, PERSISTED Workbench plan (M30).
 *
 * Execution is addressed by plan id only — never by a caller-supplied mapping list. Before any effect
 * the stored plan is re-verified against the live system; a single divergence makes the whole plan
 * PLAN_STALE and nothing is executed. Within execution each item is placed through the File Operation
 * Journal with per-item isolation, and an approved strategy that can no longer be honoured fails
 * closed rather than silently degrading into a different effect.
 */

export interface PlanExecuteItemResult {
  itemId: string;
  sourcePath: string;
  targetPath: string;
  status: "imported" | "failed" | "skipped";
  reason: string | null;
  /** Historical completion recorded before this invocation; no new effect is claimed. */
  previouslyCompleted?: true;
}

export interface PlanExecuteResult {
  planId: string;
  planOnly: boolean;
  stale: boolean;
  conflicts: PlanConflict[];
  results: PlanExecuteItemResult[];
  /** Newly imported items in this invocation only. */
  imported: number;
  /** Items already recorded imported when this invocation began, including on stale/preview returns. */
  priorCompleted: number;
  failed: number;
}

export interface PlanExecuteOptions {
  safeMode?: boolean;
  jobId?: string | null;
  ownershipOf?: (sourcePath: string) => Promise<string>;
  representationOf?: (item: StoredPlanItem) => Promise<string | null>;
  identityRevisionOf?: (item: StoredPlanItem) => Promise<string | null | undefined>;
  /**
   * A domain may need canonical import semantics beyond a generic file placement (Books attach a
   * format asset to Author -> Work -> Edition, for example). Returning null delegates to the shared
   * generic executor; a result means the domain path handled the item completely. Implementations
   * must carry `item.sourceContentSha256` into their own journal, make no canonical mutation before
   * that journal verifies the reviewed bytes, and return `sourceChanged` on any late digest refusal.
   * The production BookImporter follows this two-boundary contract.
   */
  executeDomainItem?: (
    item: StoredPlanItem,
    verifyTarget: () => Promise<boolean>
  ) => Promise<{
    status: "imported" | "failed" | "skipped";
    reason: string | null;
    /** Structural late-drift signal from the domain's own digest-fenced journal. */
    sourceChanged?: boolean;
    /** Non-byte review drift, such as Book naming configuration. */
    reviewChanged?: boolean;
  } | null>;
}

interface PlanExecuteItemOutcome {
  result: PlanExecuteItemResult;
  /** A source-content race is a plan conflict, never an ordinary per-item failure. */
  conflict: PlanConflict | null;
}

function reportedSourceConflict(item: StoredPlanItem, message: string): PlanConflict {
  return {
    code: "SOURCE_CHANGED",
    itemId: item.id,
    sourcePath: item.sourcePath,
    message,
    remediation:
      "Re-analyze the source and build a new plan; the reviewed content changed during execution.",
  };
}

export class WorkbenchPlanExecutor {
  private readonly store: WorkbenchPlanStore;
  constructor(
    private readonly db: Db,
    private readonly authorizeWrite?: () => Promise<EffectCapability | null>
  ) {
    this.store = new WorkbenchPlanStore(db);
  }

  async execute(planId: string, opts: PlanExecuteOptions = {}): Promise<PlanExecuteResult> {
    const plan = await this.store.load(planId);
    if (!plan) throw new Error(`workbench plan not found: ${planId}`);
    const priorCompleted = plan.items.filter((item) => item.status === "imported").length;
    const retainedOrSkipped = (item: StoredPlanItem, reason: string): PlanExecuteItemResult => ({
      itemId: item.id,
      sourcePath: item.sourcePath,
      targetPath: item.targetPath,
      ...(item.status === "imported"
        ? {
            status: "imported" as const,
            previouslyCompleted: true as const,
            reason: "Previously recorded as imported; no effects repeated. " + reason,
          }
        : { status: "skipped" as const, reason }),
    });
    const newImports = (results: PlanExecuteItemResult[]) =>
      results.filter((result) => result.status === "imported" && !result.previouslyCompleted)
        .length;

    if (plan.status === "executed") {
      return {
        planId,
        priorCompleted,
        planOnly: true,
        stale: false,
        conflicts: [],
        results: plan.items.map((item) =>
          retainedOrSkipped(item, "Plan execution was already completed.")
        ),
        imported: 0,
        failed: 0,
      };
    }

    // 1. Re-verify the reviewed evidence BEFORE any effect. Never silently rebuild a different plan.
    const probes: Parameters<WorkbenchPlanStore["verify"]>[1] = {};
    if (opts.ownershipOf) probes.ownershipOf = opts.ownershipOf;
    if (opts.representationOf) probes.representationOf = opts.representationOf;
    if (opts.identityRevisionOf) probes.identityRevisionOf = opts.identityRevisionOf;
    const conflicts = await this.store.verify(plan, probes);
    await this.store.recordConflicts(planId, conflicts);
    if (conflicts.length > 0) {
      return {
        planId,
        priorCompleted,
        planOnly: true,
        stale: true,
        conflicts,
        results: plan.items.map((item) =>
          retainedOrSkipped(
            item,
            "PLAN_STALE - the reviewed plan no longer matches the live system"
          )
        ),
        imported: 0,
        failed: 0,
      };
    }

    // 2. Safe Mode / Shadow Observe: planning and preview stay available, effects do not.
    if (opts.safeMode) {
      return {
        planId,
        priorCompleted,
        planOnly: true,
        stale: false,
        conflicts: [],
        results: plan.items.map((item) =>
          retainedOrSkipped(item, "PLAN ONLY - safe mode / shadow observe active")
        ),
        imported: 0,
        failed: 0,
      };
    }

    await this.store.markExecuting(planId, opts.jobId ?? null);
    const results: PlanExecuteItemResult[] = [];
    for (const [index, item] of plan.items.entries()) {
      if (item.status === "imported") {
        const conflict = await this.store.verifyImportedTarget(item);
        if (conflict) {
          await this.store.recordConflicts(planId, [conflict]);
          results.push(
            ...plan.items
              .slice(index)
              .map((remaining) =>
                retainedOrSkipped(
                  remaining,
                  "PLAN_STALE - retained target evidence requires review"
                )
              )
          );
          return {
            planId,
            priorCompleted,
            planOnly: results.every(
              (result) => result.status === "skipped" || result.previouslyCompleted === true
            ),
            stale: true,
            conflicts: [conflict],
            results,
            imported: newImports(results),
            failed: results.filter((result) => result.status === "failed").length,
          };
        }
        results.push(retainedOrSkipped(item, "Retained target verified."));
        continue;
      }
      const outcome = await this.#executeItem(plan, item, opts.executeDomainItem);
      results.push(outcome.result);
      if (outcome.conflict) {
        const conflict = outcome.conflict;
        await this.store.recordConflicts(planId, [conflict]);
        results.push(
          ...plan.items
            .slice(index + 1)
            .map((remaining) =>
              retainedOrSkipped(
                remaining,
                conflict.code === "SOURCE_CHANGED"
                  ? "PLAN_STALE - execution stopped at the source-content fence"
                  : "PLAN_STALE - execution stopped at the review fence"
              )
            )
        );
        return {
          planId,
          priorCompleted,
          planOnly: results.every(
            (result) => result.status === "skipped" || result.previouslyCompleted === true
          ),
          stale: true,
          conflicts: [outcome.conflict],
          results,
          imported: newImports(results),
          failed: results.filter((result) => result.status === "failed").length,
        };
      }
    }
    await this.store.markExecuted(planId);

    return {
      planId,
      priorCompleted,
      planOnly: false,
      stale: false,
      conflicts: [],
      results,
      imported: newImports(results),
      failed: results.filter((r) => r.status === "failed").length,
    };
  }

  async #executeItem(
    plan: StoredPlan,
    item: StoredPlanItem,
    executeDomainItem?: PlanExecuteOptions["executeDomainItem"]
  ): Promise<PlanExecuteItemOutcome> {
    const base = { itemId: item.id, sourcePath: item.sourcePath, targetPath: item.targetPath };
    let domainOutcomeReturned = false;
    let journalCompleted = false;
    let probeTargetConflict: PlanConflict | null = null;
    try {
      if (executeDomainItem) {
        // The callback may perform canonical and filesystem effects. Re-hash at its boundary; the
        // earlier whole-plan preflight is intentionally not trusted across intervening async work.
        const conflict = await this.store.verifySourceContent(item);
        if (conflict) {
          return {
            result: {
              ...base,
              status: "skipped",
              reason: "PLAN_STALE — source content no longer matches the reviewed plan",
            },
            conflict,
          };
        }
        const targetConflict = await this.store.verifyTargetContainment(item);
        if (targetConflict) {
          return {
            result: {
              ...base,
              status: "skipped",
              reason: "PLAN_STALE — target containment changed",
            },
            conflict: targetConflict,
          };
        }
        const verifyTarget = async () => (await this.store.verifyTargetContainment(item)) === null;
        const domainResult = await executeDomainItem(item, verifyTarget);
        const postDomainTargetConflict = await this.store.verifyTargetContainment(item);
        if (postDomainTargetConflict) {
          return {
            result: {
              ...base,
              status: "skipped",
              reason: "PLAN_STALE — target containment changed",
            },
            conflict: postDomainTargetConflict,
          };
        }
        if (domainResult) {
          domainOutcomeReturned = true;
          if (domainResult.reviewChanged) {
            return {
              result: {
                ...base,
                status: "skipped",
                reason: "PLAN_STALE — domain resolution changed during execution",
              },
              conflict: {
                code: "PLAN_STALE",
                itemId: item.id,
                sourcePath: item.sourcePath,
                message:
                  domainResult.reason ?? "The reviewed domain settings changed during execution.",
                remediation:
                  "Inspect any retained journal artifact, then re-analyze and review before retrying.",
              },
            };
          }
          if (domainResult.sourceChanged) {
            const lateConflict =
              (await this.store.verifySourceContent(item)) ??
              reportedSourceConflict(
                item,
                "the domain journal reported that source content changed after review"
              );
            return {
              result: {
                ...base,
                status: "skipped",
                reason: "PLAN_STALE — source changed during domain execution",
              },
              conflict: lateConflict,
            };
          }
          await this.store.recordItemResult(
            item.id,
            domainResult.status,
            domainResult.reason,
            null
          );
          return { result: { ...base, ...domainResult }, conflict: null };
        }
      }
      if (item.strategy === "register")
        return {
          result: {
            ...base,
            status: "skipped",
            reason: "Registration requires a canonical video inventory handler",
          },
          conflict: null,
        };
      const approved: ImportStrategy = item.strategy;
      const eff = policyFor(approved);
      const importPlan = await planImport({
        authorizeProbe: async () => {
          probeTargetConflict = await this.store.verifyTargetContainment(item);
          if (probeTargetConflict) return null;
          const capability = this.authorizeWrite ? await this.authorizeWrite() : null;
          // Authorization may yield while a reviewed parent is replaced. Do not hand the
          // capability to a topology probe until the original target is proven again.
          probeTargetConflict = await this.store.verifyTargetContainment(item);
          return probeTargetConflict ? null : capability;
        },
        files: [{ sourcePath: item.sourcePath, targetPath: item.targetPath, role: "media" }],
        policy: eff.policy,
        preserveSource: item.preserveSource || eff.preserveSource,
      });
      const plannedTargetConflict =
        probeTargetConflict ?? (await this.store.verifyTargetContainment(item));
      if (plannedTargetConflict) {
        return {
          result: {
            ...base,
            status: "skipped",
            reason: "PLAN_STALE — target containment changed during planning",
          },
          conflict: plannedTargetConflict,
        };
      }

      // STRATEGY FIDELITY — the operator reviewed a specific effect. planImport degrades a link to a
      // byte-doubling COPY across filesystems; a reviewed HARDLINK that would now copy is refused, not
      // substituted. reflink is accepted for an approved hardlink because it does not double bytes.
      const effective = (importPlan.files.find((f) => f.role === "media") ?? importPlan.files[0])
        ?.strategy;
      if (approved === "hardlink" && effective === "copy") {
        const reason = `refused — reviewed HARDLINK would become a byte-doubling COPY on this target; ${importPlan.warnings.join("; ") || "cross-device"}. Re-plan with an explicit copy strategy to accept the duplication.`;
        await this.store.recordItemResult(item.id, "skipped", reason, null);
        return { result: { ...base, status: "skipped", reason }, conflict: null };
      }
      if (approved === "move" && effective !== "move") {
        const reason = `refused — reviewed MOVE would now be performed as ${effective ?? "an unknown strategy"}; re-plan so the reviewed effect matches the achievable effect.`;
        await this.store.recordItemResult(item.id, "skipped", reason, null);
        return { result: { ...base, status: "skipped", reason }, conflict: null };
      }
      if ((approved === "copy" || approved === "hardlink") && effective === "move") {
        const reason = `refused — reviewed ${approved.toUpperCase()} would consume the source via MOVE; re-plan explicitly.`;
        await this.store.recordItemResult(item.id, "skipped", reason, null);
        return { result: { ...base, status: "skipped", reason }, conflict: null };
      }

      // createPlan is the first File Operation Journal write. Repeat the full digest immediately
      // before it so a same-inode/same-size rewrite during planning cannot inherit the approval.
      const conflict = await this.store.verifySourceContent(item);
      if (conflict) {
        return {
          result: {
            ...base,
            status: "skipped",
            reason: "PLAN_STALE — source content no longer matches the reviewed plan",
          },
          conflict,
        };
      }
      // Persist the reviewed full digest into every journal expectation. The generic planner has no
      // effects; attaching it only after the boundary recheck keeps a mismatch a typed PLAN_STALE
      // conflict while the journal still enforces the digest before its own filesystem operations.
      for (const file of importPlan.files) {
        if (file.sourcePath === item.sourcePath && item.sourceContentSha256) {
          file.sourceContentSha256 = item.sourceContentSha256;
        }
      }
      const executor = new ImportExecutor(this.db, {
        authorizeWrite: this.authorizeWrite ?? (async () => null),
        verifyTarget: async () => (await this.store.verifyTargetContainment(item)) === null,
      });
      await executor.createPlan(importPlan);
      const report = await executor.execute(importPlan.id);
      if (report.status !== "completed") {
        const targetConflict = await this.store.verifyTargetContainment(item);
        if (targetConflict) {
          return {
            result: {
              ...base,
              status: "skipped",
              reason: "PLAN_STALE — target containment changed",
            },
            conflict: targetConflict,
          };
        }
        // The journal has its own full-digest fence. If it refused because the reviewed source
        // drifted after our last boundary check, preserve that as PLAN_STALE and stop the batch
        // instead of collapsing it into an ordinary failed item and marking the plan executed.
        if (report.sourceChanged) {
          const lateConflict =
            (await this.store.verifySourceContent(item)) ??
            reportedSourceConflict(
              item,
              "the File Operation Journal reported that source content changed after review"
            );
          return {
            result: {
              ...base,
              status: "skipped",
              reason: "PLAN_STALE — source changed during journal execution",
            },
            conflict: lateConflict,
          };
        }
        const reason = `journaled import ${report.status}`;
        await this.store.recordItemResult(item.id, "failed", reason, importPlan.id);
        return { result: { ...base, status: "failed", reason }, conflict: null };
      }
      journalCompleted = true;
      await reconcileImportedFiles(this.db, importPlan.id);
      await this.store.recordItemResult(item.id, "imported", null, importPlan.id);
      return { result: { ...base, status: "imported", reason: null }, conflict: null };
    } catch (err) {
      // per-item isolation — one failure never aborts the batch (existing journal semantics)
      if (!domainOutcomeReturned && !journalCompleted) {
        const targetConflict =
          probeTargetConflict ?? (await this.store.verifyTargetContainment(item));
        if (targetConflict) {
          return {
            result: {
              ...base,
              status: "skipped",
              reason: "PLAN_STALE — target containment changed while the item was executing",
            },
            conflict: targetConflict,
          };
        }
        const lateConflict = await this.store.verifySourceContent(item);
        if (lateConflict) {
          return {
            result: {
              ...base,
              status: "skipped",
              reason: "PLAN_STALE — source changed while the item was executing",
            },
            conflict: lateConflict,
          };
        }
      }
      const reason = (err as Error).message;
      await this.store.recordItemResult(item.id, "failed", reason, null);
      void plan;
      return { result: { ...base, status: "failed", reason }, conflict: null };
    }
  }
}
