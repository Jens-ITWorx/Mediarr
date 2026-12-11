import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { successDescriptor } from "@mediarr/contracts/success-messages";
import {
  integrityClassPresentation,
  integrityPlanPresentation,
  integrityStepPresentation,
  type IntegrityPresentation,
} from "./integrityPresentation.js";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  nowIso,
  isPostgresDb,
  type Db,
  type IntegrityRepairPlanStatus,
  type IntegrityRepairPlansTable,
  type IntegrityRepairStepStatus,
  type IntegrityRepairStepsTable,
} from "@mediarr/database";
import { EventLog, type DomainEvent, type JobContext } from "@mediarr/jobs";
import { adultNotFound, registerPrivateCorrelation } from "./adultScope.js";

/**
 * Generic Library Integrity repair-plan executor (master TODO 340).
 *
 * Every repairable finding class registers ONE definition: a read-only plan builder from current
 * evidence, per-step precondition checks re-run at execution time, and idempotent step executors that
 * go through the existing effect paths (guarded command boundary / recycle journal, durable outbox,
 * Attention inbox, EffectBroker). The executor owns everything that used to be re-implemented per
 * class: durable plan records with a single-use review token bound to the evidence revision (valid
 * PLAN_TOKEN_TTL_MS for the first run; a started plan resumes without it), dry-run, reviewed
 * execution as a durable job, per-step status, resume after interruption, refusal on drift,
 * deny-all/Observe gating, audit events and adult-scope privacy.
 *
 * Invariants:
 *  - dry-run and planning never mutate domain state (planning persists only the plan record);
 *  - execution re-derives the evidence revision before the first step and refuses on drift;
 *  - every step re-verifies its own preconditions immediately before it runs, and a step that was
 *    interrupted mid-flight is re-classified (`already_done` / ready / refused), never blindly re-run;
 *  - every step re-authorizes the plan's mutation op through the EffectBroker before it runs;
 *  - step params (which may name host paths) never leave the server.
 */

export interface RepairScope {
  adult: boolean;
}

export interface RepairStepDraft {
  kind: string;
  /** operator-facing text; must not contain host paths */
  description: string;
  /** server-side only */
  params: Record<string, unknown>;
  /** operator-facing evidence the step will re-verify; must not contain host paths */
  preconditions: Record<string, unknown>;
}

export interface RepairPlanDraft {
  /** digest of the current evidence the plan was built from */
  revision: string;
  resourceRef: string | null;
  title: string;
  /** operator-facing, safe to project */
  summary: Record<string, unknown>;
  /** the EffectBroker DB_MUTATE op re-authorized at execution and before every step */
  mutationOp: string;
  /**
   * Set when the current runtime would only plan this repair (for example Safe Mode for a recycle):
   * dry-run reports canExecute=false and execution refuses up front without refusing the plan.
   */
  blockedReason?: string | null;
  steps: RepairStepDraft[];
}

export interface StoredRepairStep {
  ordinal: number;
  kind: string;
  description: string;
  params: Record<string, unknown>;
  preconditions: Record<string, unknown>;
  status: IntegrityRepairStepStatus;
  attempts: number;
  startedAt: string | null;
}

export interface RepairStepContext<T> {
  db: Db;
  planId: string;
  correlationId: string;
  actorUserId: string | null;
  jobId: string | null;
  target: T;
  step: StoredRepairStep;
  /** Actual JobEngine generation fence; destructive classes must require it. */
  assertActive?: JobContext["assertActive"];
  withActiveTransaction?: JobContext["withActiveTransaction"];
  signal?: AbortSignal;
}

export type RepairStepCheck =
  | { state: "ready" }
  /** temporarily not runnable (Safe Mode / runtime): the step stays pending, the plan resumable */
  | { state: "blocked"; reason: string }
  | { state: "already_done"; result: Record<string, unknown> }
  | { state: "refused"; reason: string };

/** Thrown by a step executor when its effect path refuses for good (shared file, changed bytes). */
export class RepairStepRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepairStepRefusedError";
  }
}

/** Thrown by a step executor when the runtime only planned the effect (Safe Mode); resumable. */
export class RepairStepBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepairStepBlockedError";
  }
}

export interface RepairFindingView {
  /** canonical target to send to dry-run / plan creation */
  target: Record<string, unknown>;
  title: string;
  detail: string;
  detailMessage?: ApiMessageDescriptor | undefined;
}

export interface IntegrityRepairClass<T> {
  id: string;
  label: string;
  description: string;
  /** what the steps do, for the operator */
  effect: "recycle" | "external-refresh" | "review-item" | "database";
  targetSchema: z.ZodType<T>;
  /** Privacy classification from the target alone, before any evidence is read. */
  isAdult(target: T, db: Db): Promise<boolean>;
  /**
   * When true, an adult target outside the adult scope is NOT answered with the generic 404: the
   * class's own `plan` (which receives the caller's scope) must fail exactly as for a target that
   * does not exist, so a guessed target cannot reveal where the adult domain lives.
   */
  concealsOutOfScopeAdult?: boolean;
  /** Read-only. Throws an AppError when the finding is not (or no longer) repairable. */
  plan(
    target: T,
    ctx: { db: Db; actorUserId: string; scope: RepairScope }
  ): Promise<RepairPlanDraft>;
  /** Read-only precondition re-verification immediately before one step runs. */
  check(ctx: RepairStepContext<T>): Promise<RepairStepCheck>;
  /** Idempotent effect through an existing guarded effect path. */
  execute(ctx: RepairStepContext<T>): Promise<Record<string, unknown>>;
  /** Optional bounded list of current repairable findings (safe projection). */
  findings?(scope: RepairScope, db: Db): Promise<RepairFindingView[]>;
}

export interface RepairStepView extends IntegrityPresentation {
  ordinal: number;
  kind: string;
  description: string;
  preconditions: Record<string, unknown>;
  status: IntegrityRepairStepStatus;
  attempts: number;
  result: Record<string, unknown> | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RepairPlanView extends IntegrityPresentation {
  id: string;
  findingClass: string;
  status: IntegrityRepairPlanStatus;
  title: string;
  summary: Record<string, unknown>;
  resourceRef: string | null;
  evidenceRevision: string;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
  completedAt: string | null;
  jobId: string | null;
  /** true while the plan's durable job is queued or running */
  jobActive: boolean;
  refusal: string | null;
  steps: RepairStepView[];
}

export interface RepairDryRunView extends IntegrityPresentation {
  findingClass: string;
  title: string;
  summary: Record<string, unknown>;
  resourceRef: string | null;
  evidenceRevision: string;
  readOnly: true;
  canExecute: boolean;
  executionDeniedReason: string | null;
  executionDeniedMessage?: ApiMessageDescriptor | undefined;
  steps: Pick<
    RepairStepView,
    "ordinal" | "kind" | "description" | "descriptionMessage" | "preconditions"
  >[];
}

export interface IntegrityRepairExecutorDeps {
  db: Db;
  enqueue(
    type: string,
    payload: unknown,
    options: {
      idempotencyKey: string;
      correlationId: string;
      resourceRef?: string;
      maxAttempts: number;
    }
  ): Promise<string>;
  jobStatus(jobId: string): Promise<string | null>;
  appendEvent(
    type: string,
    options: { correlationId: string; resourceRef?: string; jobId?: string; payload: unknown }
  ): Promise<unknown>;
  /** Publish an event only after its generation-fenced state/audit transaction commits. */
  publishCommitted?(event: DomainEvent): Promise<void>;
  /** EffectBroker DB_MUTATE authorization against the current runtime mode / deny-all profile. */
  authorize(db: Db, op: string): Promise<boolean>;
}

export const INTEGRITY_REPAIR_JOB = "integrity.repair-execute";
const RUNTIME_DENIED = "Library changes are disabled in the current runtime mode";
const ACTIVE_JOB_STATES = new Set(["queued", "running"]);
/** A reviewed plan's token authorizes its FIRST run only within this window. */
export const PLAN_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const SUPERSEDED = "Superseded by a newer review";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Stable JSON (sorted keys) so equal targets and evidence always hash identically. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  return JSON.stringify(value ?? null);
}

export const evidenceDigest = (value: unknown): string => sha256(canonicalJson(value));

const tokenHash = (planId: string, revision: string, token: string) =>
  sha256(`${planId}\u0000${revision}\u0000${token}`);

const parse = <T>(value: string | null, fallback: T): T => {
  if (value === null) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

/** Error text recorded on a step/plan: AppError messages are written for operators; others are not. */
const safeMessage = (error: unknown): string =>
  error instanceof AppError || error instanceof RepairStepRefusedError
    ? error.message.slice(0, 500)
    : "The step failed unexpectedly; review the finding and resume the plan.";

export class IntegrityRepairExecutor {
  readonly #classes = new Map<string, IntegrityRepairClass<unknown>>();

  constructor(private readonly deps: IntegrityRepairExecutorDeps) {}

  register<T>(definition: IntegrityRepairClass<T>): void {
    if (this.#classes.has(definition.id))
      throw new Error(`Integrity repair class "${definition.id}" is already registered`);
    this.#classes.set(definition.id, definition as IntegrityRepairClass<unknown>);
  }

  classes(): {
    id: string;
    label: string;
    labelMessage?: ApiMessageDescriptor;
    description: string;
    descriptionMessage?: ApiMessageDescriptor;
    effect: string;
    listsFindings: boolean;
  }[] {
    return [...this.#classes.values()].map((definition) => ({
      id: definition.id,
      label: definition.label,
      description: definition.description,
      effect: definition.effect,
      listsFindings: typeof definition.findings === "function",
      ...integrityClassPresentation(definition.id),
    }));
  }

  #class(id: string): IntegrityRepairClass<unknown> {
    const definition = this.#classes.get(id);
    if (!definition)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.unknown_repair_finding_class_622748ef7d"),
        404
      );
    return definition;
  }

  #target(definition: IntegrityRepairClass<unknown>, raw: unknown): unknown {
    const parsed = definition.targetSchema.safeParse(raw);
    if (!parsed.success)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.invalid_repair_target_for_this_c60ddc1cb9"),
        400
      );
    return parsed.data;
  }

  async #visibleTarget(
    classId: string,
    rawTarget: unknown,
    scope: RepairScope,
    actorUserId: string
  ) {
    const definition = this.#class(classId);
    const target = this.#target(definition, rawTarget);
    const adult = await definition.isAdult(target, this.deps.db);
    if (adult && !scope.adult) {
      // Outside the adult scope an adult finding does not exist (404, never 403) — or, for a class
      // whose own "does not exist" answer differs, exactly that answer.
      if (definition.concealsOutOfScopeAdult)
        await definition.plan(target, { db: this.deps.db, actorUserId, scope });
      throw adultNotFound();
    }
    const draft = await definition.plan(target, { db: this.deps.db, actorUserId, scope });
    return { definition, target, adult, draft };
  }

  async findings(classId: string, scope: RepairScope): Promise<RepairFindingView[]> {
    const definition = this.#class(classId);
    if (!definition.findings) return [];
    return definition.findings(scope, this.deps.db);
  }

  /** Read-only plan projection: no plan record, no event, no effect. */
  async dryRun(
    classId: string,
    rawTarget: unknown,
    actorUserId: string,
    scope: RepairScope
  ): Promise<RepairDryRunView> {
    const { definition, draft } = await this.#visibleTarget(classId, rawTarget, scope, actorUserId);
    const authorized = await this.deps.authorize(this.deps.db, draft.mutationOp);
    const canExecute = authorized && !draft.blockedReason;
    return {
      findingClass: definition.id,
      title: draft.title,
      ...integrityPlanPresentation(definition.id, draft.summary),
      summary: draft.summary,
      resourceRef: draft.resourceRef,
      evidenceRevision: draft.revision,
      readOnly: true,
      canExecute,
      executionDeniedReason: canExecute
        ? null
        : authorized
          ? (draft.blockedReason ?? null)
          : RUNTIME_DENIED,
      ...(canExecute
        ? {}
        : !authorized
          ? {
              executionDeniedMessage: applicationMessage(
                "apiMessage.library_changes_are_disabled_in_4521b18d0e"
              ).displayMessage,
            }
          : definition.id === "corruption.recycle" && draft.blockedReason
            ? { executionDeniedMessage: successDescriptor("successMessage.integrity.safeMode") }
            : {}),
      steps: draft.steps.map((step, index) => ({
        ordinal: index,
        kind: step.kind,
        description: step.description,
        preconditions: step.preconditions,
        ...integrityStepPresentation(definition.id, draft.summary, step.kind, step.preconditions),
      })),
    };
  }

  /**
   * Persist a reviewed plan. Returns the single-use review token the operator presents for the first
   * run (valid PLAN_TOKEN_TTL_MS). Older unstarted, failed or abandoned plans for the same finding
   * are superseded; one with an active job blocks a new review.
   */
  async createPlan(
    classId: string,
    rawTarget: unknown,
    actorUserId: string,
    scope: RepairScope,
    correlationId: string
  ): Promise<{ plan: RepairPlanView; token: string }> {
    const { definition, target, adult, draft } = await this.#visibleTarget(
      classId,
      rawTarget,
      scope,
      actorUserId
    );
    if (draft.steps.length === 0)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.nothing_to_repair_for_this_1e1f35685b"),
        409
      );
    const targetJson = canonicalJson(target);
    const targetKey = sha256(`${definition.id}\u0000${targetJson}`);
    const planId = randomUUID();
    const token = randomBytes(32).toString("hex");
    const planCorrelation = randomUUID();
    const now = nowIso();
    if (adult) await registerPrivateCorrelation(this.deps.db, planCorrelation);
    const executing = await this.deps.db
      .selectFrom("integrity_repair_plans")
      .selectAll()
      .where("finding_class", "=", definition.id)
      .where("target_key", "=", targetKey)
      .where("status", "=", "executing")
      .execute();
    const abandoned: string[] = [];
    for (const row of executing) {
      if (await this.#jobActive(row))
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.a_repair_for_this_finding_2c97bc47ce"),
          409
        );
      abandoned.push(row.id);
    }
    try {
      await this.deps.db.transaction().execute(async (trx) => {
        // Unstarted, failed and abandoned (executing without an active job) plans for the same finding
        // are superseded by the fresh review; their remaining steps never run. The partial unique index
        // (one planned/executing plan per finding) makes a concurrent second review fail closed.
        await trx
          .updateTable("integrity_repair_plans")
          .set({ status: "refused", refusal: SUPERSEDED, updated_at: now })
          .where("finding_class", "=", definition.id)
          .where("target_key", "=", targetKey)
          .where((eb) =>
            abandoned.length
              ? eb.or([
                  eb("status", "in", ["planned", "failed"]),
                  eb.and([eb("status", "=", "executing"), eb("id", "in", abandoned)]),
                ])
              : eb("status", "in", ["planned", "failed"])
          )
          .execute();
        await trx
          .insertInto("integrity_repair_plans")
          .values({
            id: planId,
            finding_class: definition.id,
            target_key: targetKey,
            target: targetJson,
            resource_ref: draft.resourceRef,
            privacy_scope: adult ? "adult" : null,
            status: "planned",
            evidence_revision: draft.revision,
            token_hash: tokenHash(planId, draft.revision, token),
            mutation_op: draft.mutationOp,
            title: draft.title,
            summary: JSON.stringify(draft.summary),
            correlation_id: planCorrelation,
            created_by: actorUserId,
            created_at: now,
            updated_at: now,
            reviewed_by: null,
            reviewed_at: null,
            job_id: null,
            refusal: null,
            completed_at: null,
          })
          .execute();
        await trx
          .insertInto("integrity_repair_steps")
          .values(
            draft.steps.map((step, ordinal) => ({
              plan_id: planId,
              ordinal,
              kind: step.kind,
              description: step.description,
              params: JSON.stringify(step.params),
              preconditions: JSON.stringify(step.preconditions),
              status: "pending" as const,
              attempts: 0,
              result: null,
              error: null,
              started_at: null,
              finished_at: null,
              updated_at: now,
            }))
          )
          .execute();
      });
    } catch (error) {
      // The partial unique index: another review of this finding was saved concurrently.
      if (/unique|duplicate/i.test(error instanceof Error ? error.message : ""))
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.another_review_of_this_finding_0de0f5e105"),
          409
        );
      throw error;
    }
    await this.#audit("integrity.repair.planned", planId, planCorrelation, draft.resourceRef, {
      findingClass: definition.id,
      actorUserId,
      requestCorrelationId: correlationId,
      evidenceRevision: draft.revision,
      steps: draft.steps.length,
    });
    return { plan: (await this.#view(planId))!, token };
  }

  async #row(planId: string): Promise<IntegrityRepairPlansTable | undefined> {
    return this.deps.db
      .selectFrom("integrity_repair_plans")
      .selectAll()
      .where("id", "=", planId)
      .executeTakeFirst();
  }

  async #steps(planId: string): Promise<IntegrityRepairStepsTable[]> {
    return this.deps.db
      .selectFrom("integrity_repair_steps")
      .selectAll()
      .where("plan_id", "=", planId)
      .orderBy("ordinal")
      .execute();
  }

  async #view(planId: string): Promise<RepairPlanView | null> {
    const row = await this.#row(planId);
    if (!row) return null;
    return this.#project(row, await this.#steps(planId), await this.#jobActive(row));
  }

  #project(
    row: IntegrityRepairPlansTable,
    steps: IntegrityRepairStepsTable[],
    jobActive: boolean
  ): RepairPlanView {
    const summary = parse<Record<string, unknown>>(row.summary, {});
    return {
      id: row.id,
      findingClass: row.finding_class,
      status: row.status,
      title: row.title,
      summary,
      ...integrityPlanPresentation(row.finding_class, summary),
      resourceRef: row.resource_ref,
      evidenceRevision: row.evidence_revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      reviewedAt: row.reviewed_at,
      completedAt: row.completed_at,
      jobId: row.job_id,
      jobActive,
      refusal: row.refusal,
      steps: steps.map((step) => {
        const preconditions = parse<Record<string, unknown>>(step.preconditions, {});
        return {
          ordinal: step.ordinal,
          kind: step.kind,
          description: step.description,
          preconditions,
          ...integrityStepPresentation(row.finding_class, summary, step.kind, preconditions),
          status: step.status,
          attempts: step.attempts,
          result: parse(step.result, null),
          error: step.error,
          startedAt: step.started_at,
          finishedAt: step.finished_at,
        };
      }),
    };
  }

  async getPlan(planId: string, scope: RepairScope): Promise<RepairPlanView> {
    const row = await this.#row(planId);
    if (!row || (row.privacy_scope === "adult" && !scope.adult))
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.repair_plan_not_found_6b9e52fdcc"),
        404
      );
    return this.#project(row, await this.#steps(planId), await this.#jobActive(row));
  }

  async #jobActive(row: IntegrityRepairPlansTable): Promise<boolean> {
    if (!row.job_id) return false;
    const status = await this.deps.jobStatus(row.job_id);
    return status !== null && ACTIVE_JOB_STATES.has(status);
  }

  async listPlans(scope: RepairScope, limit = 50): Promise<RepairPlanView[]> {
    const rows = await this.deps.db
      .selectFrom("integrity_repair_plans")
      .selectAll()
      .$if(!scope.adult, (query) => query.where("privacy_scope", "is", null))
      .orderBy("created_at", "desc")
      .orderBy("id")
      .limit(Math.min(Math.max(limit, 1), 200))
      .execute();
    const views: RepairPlanView[] = [];
    for (const row of rows)
      views.push(this.#project(row, await this.#steps(row.id), await this.#jobActive(row)));
    return views;
  }

  /**
   * Refuse a plan, but only from `from`: the pre-claim drift check refuses only a still-`planned`
   * plan, so a racing double submit can never flip a plan another request already started.
   */
  async #refusePlan(
    row: IntegrityRepairPlansTable,
    reason: string,
    ordinal: number | null,
    from: IntegrityRepairPlanStatus[] = ["executing"]
  ): Promise<boolean> {
    const now = nowIso();
    const updated = await this.deps.db
      .updateTable("integrity_repair_plans")
      .set({ status: "refused", refusal: reason, updated_at: now })
      .where("id", "=", row.id)
      .where("status", "in", from)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) !== 1) return false;
    await this.#audit("integrity.repair.refused", row.id, row.correlation_id, row.resource_ref, {
      findingClass: row.finding_class,
      reason,
      step: ordinal,
    });
    return true;
  }

  /**
   * Reviewed execution (first run) or resume (interrupted/failed plan). Always: privacy and the
   * EffectBroker gate. The first run requires the plan token and re-derives the whole-plan evidence
   * revision, refusing on drift. A resume continues an execution that was already reviewed: a token
   * presented is still verified, but an operator who lost it (reload) may resume without it, because
   * every remaining step re-verifies its own preconditions before it runs. Execution itself is a
   * durable job; a plan with an active job is not enqueued twice.
   */
  async execute(
    planId: string,
    token: string | null,
    actorUserId: string,
    scope: RepairScope,
    correlationId: string
  ): Promise<{ plan: RepairPlanView; jobId: string; resumed: boolean }> {
    const row = await this.#row(planId);
    if (!row || (row.privacy_scope === "adult" && !scope.adult))
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.repair_plan_not_found_6b9e52fdcc"),
        404
      );
    if (token !== null || row.status === "planned") {
      const expected = Buffer.from(row.token_hash, "hex");
      const presented = Buffer.from(tokenHash(row.id, row.evidence_revision, token ?? ""), "hex");
      if (
        token === null ||
        expected.length !== presented.length ||
        !timingSafeEqual(expected, presented)
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.the_plan_token_does_not_a319cc9d51"),
          409
        );
    }
    if (row.status === "completed" || row.status === "refused")
      throw new AppError(
        ErrorCode.CONFLICT,
        row.status === "completed"
          ? "This repair plan has already completed"
          : "This repair plan was refused; review the finding again",
        409
      );
    const definition = this.#class(row.finding_class);
    const target = this.#target(definition, parse(row.target, null));
    const resumed = row.status !== "planned";
    if (!resumed && Date.parse(row.created_at) + PLAN_TOKEN_TTL_MS < Date.now()) {
      const reason = "The review expired before it was run; review the finding again";
      await this.#refusePlan(row, reason, null, ["planned"]);
      throw new AppError(ErrorCode.CONFLICT, reason, 409);
    }
    if (!(await this.deps.authorize(this.deps.db, row.mutation_op)))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
        503
      );

    if (!resumed) {
      // Refusal on drift: the plan executes only against exactly the evidence it was built from.
      // Only a still-planned plan is refused: a concurrent submit that already started it wins.
      const refuseIfStillPlanned = async (
        reason: string,
        message: ConstructorParameters<typeof AppError>[1]
      ): Promise<never> => {
        if (!(await this.#refusePlan(row, reason, null, ["planned"])))
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.the_plan_changed_concurrently_reload_fc6e1473d7"),
            409
          );
        throw new AppError(ErrorCode.CONFLICT, message, 409);
      };
      let current: RepairPlanDraft;
      try {
        // The plan was created in the reviewer's scope; its own evidence is read unfiltered.
        current = await definition.plan(target, {
          db: this.deps.db,
          actorUserId,
          scope: { adult: true },
        });
      } catch (error) {
        const reason =
          error instanceof AppError ? error.message : "The finding could not be re-verified";
        return refuseIfStillPlanned(
          reason,
          applicationMessage("apiMessage.the_finding_changed_since_review_ec94acdb6b", {
            apiValue0: `${reason}`,
          })
        );
      }
      if (current.revision !== row.evidence_revision) {
        const reason = "The evidence changed since the plan was reviewed; review the finding again";
        return refuseIfStillPlanned(reason, reason);
      }
      // Safe Mode (plan-only) refuses up front; the plan stays reviewed and can run later.
      if (current.blockedReason)
        throw new AppError(ErrorCode.EFFECT_DENIED, current.blockedReason, 503);
    } else if (row.job_id) {
      const status = await this.deps.jobStatus(row.job_id);
      if (status && ACTIVE_JOB_STATES.has(status))
        return { plan: (await this.#view(planId))!, jobId: row.job_id, resumed: true };
    }

    const now = nowIso();
    if (resumed)
      // A failed step is retried only through its own precondition re-check.
      await this.deps.db
        .updateTable("integrity_repair_steps")
        .set({ status: "pending", error: null, updated_at: now })
        .where("plan_id", "=", planId)
        .where("status", "=", "failed")
        .execute();
    const claimed = await this.deps.db
      .updateTable("integrity_repair_plans")
      .set({
        status: "executing",
        refusal: null,
        updated_at: now,
        ...(resumed ? {} : { reviewed_by: actorUserId, reviewed_at: now }),
      })
      .where("id", "=", planId)
      .where("status", "=", row.status)
      .executeTakeFirst();
    if (Number(claimed.numUpdatedRows) !== 1)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_plan_changed_concurrently_reload_fc6e1473d7"),
        409
      );
    const jobId = await this.deps.enqueue(
      INTEGRITY_REPAIR_JOB,
      { planId },
      {
        idempotencyKey: `integrity-repair:${planId}`,
        correlationId: row.correlation_id,
        ...(row.resource_ref ? { resourceRef: row.resource_ref } : {}),
        maxAttempts: 3,
      }
    );
    await this.deps.db
      .updateTable("integrity_repair_plans")
      .set({ job_id: jobId })
      .where("id", "=", planId)
      .execute();
    await this.#audit(
      resumed ? "integrity.repair.resumed" : "integrity.repair.executing",
      planId,
      row.correlation_id,
      row.resource_ref,
      { findingClass: row.finding_class, actorUserId, requestCorrelationId: correlationId, jobId }
    );
    return { plan: (await this.#view(planId))!, jobId, resumed };
  }

  async #setStep(
    planId: string,
    ordinal: number,
    values: Partial<Omit<IntegrityRepairStepsTable, "plan_id" | "ordinal">>,
    db: Db = this.deps.db
  ) {
    await db
      .updateTable("integrity_repair_steps")
      .set({ ...values, updated_at: nowIso() })
      .where("plan_id", "=", planId)
      .where("ordinal", "=", ordinal)
      .execute();
  }

  /** Durable job body. Every runner-owned state transition and audit shares its execution fence. */
  async run(
    ctx: Pick<JobContext, "jobId" | "payload" | "signal"> &
      Partial<Pick<JobContext, "assertActive" | "withActiveTransaction">>
  ): Promise<Record<string, unknown>> {
    const planId = (ctx.payload as { planId?: unknown } | null)?.planId;
    if (typeof planId !== "string") return { skipped: "invalid payload" };
    const row = await this.#row(planId);
    if (!row || row.status !== "executing") return { skipped: "plan is not executing", planId };
    const definition = this.#class(row.finding_class);
    const target = this.#target(definition, parse(row.target, null));
    type Audit = (type: string, payload: Record<string, unknown>) => Promise<void>;
    const persist = async (work: (db: Db, audit: Audit) => Promise<void>) => {
      const committed: DomainEvent[] = [];
      if (ctx.withActiveTransaction) {
        await ctx.withActiveTransaction(async (trx) => {
          await ctx.assertActive?.(trx);
          let currentQuery = trx
            .selectFrom("integrity_repair_plans")
            .select(["status", "job_id"])
            .where("id", "=", planId);
          if (isPostgresDb(trx)) currentQuery = currentQuery.forUpdate();
          const current = await currentQuery.executeTakeFirst();
          if (current?.status !== "executing" || current.job_id !== ctx.jobId)
            throw new Error("Repair execution was superseded");
          const log = new EventLog(trx);
          await work(trx, async (type, payload) => {
            committed.push(
              await log.append(type, {
                correlationId: row.correlation_id,
                ...(row.resource_ref ? { resourceRef: row.resource_ref } : {}),
                jobId: ctx.jobId,
                payload: { version: 1, planId, ...payload },
              })
            );
          });
        });
        // No callback/publication escapes a rolled-back generation transaction.
        for (const event of committed) await this.deps.publishCommitted?.(event);
      } else {
        // Compatibility for existing synthetic non-destructive contexts. New byte-effect classes
        // require the real bridge themselves and can never reach their effect through this path.
        await ctx.assertActive?.();
        await work(this.deps.db, (type, payload) =>
          this.#audit(type, planId, row.correlation_id, row.resource_ref, payload)
        );
      }
    };
    type StepUpdate = Partial<Omit<IntegrityRepairStepsTable, "plan_id" | "ordinal">>;
    const updateStep = (db: Db, ordinal: number, values: StepUpdate) =>
      this.#setStep(planId, ordinal, values, db);
    const updatePlan = async (db: Db, values: Partial<IntegrityRepairPlansTable>) => {
      const changed = await db
        .updateTable("integrity_repair_plans")
        .set({ ...values, updated_at: nowIso() })
        .where("id", "=", planId)
        .where("status", "=", "executing")
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) !== 1) throw new Error("Repair execution was superseded");
    };
    const refuse = async (ordinal: number, reason: string) =>
      persist(async (db, audit) => {
        await updateStep(db, ordinal, { status: "refused", error: reason, finished_at: nowIso() });
        await updatePlan(db, { status: "refused", refusal: reason });
        await audit("integrity.repair.refused", {
          findingClass: row.finding_class,
          reason,
          step: ordinal,
        });
      });
    const steps = await this.#steps(planId);
    for (const step of steps) {
      if (step.status === "done" || step.status === "already_done") continue;
      if (step.status === "refused") return { planId, status: "refused" };
      ctx.signal.throwIfAborted();
      await ctx.assertActive?.();
      if (!(await this.deps.authorize(this.deps.db, row.mutation_op))) {
        await persist(async (_db, audit) =>
          audit("integrity.repair.suppressed", {
            findingClass: row.finding_class,
            step: step.ordinal,
            reason: RUNTIME_DENIED,
          })
        );
        return { planId, status: "suppressed", step: step.ordinal };
      }
      const stored: StoredRepairStep = {
        ordinal: step.ordinal,
        kind: step.kind,
        description: step.description,
        params: parse(step.params, {}),
        preconditions: parse(step.preconditions, {}),
        status: step.status,
        attempts: step.attempts,
        startedAt: step.started_at,
      };
      const stepCtx: RepairStepContext<unknown> = {
        db: this.deps.db,
        planId,
        correlationId: row.correlation_id,
        actorUserId: row.reviewed_by,
        jobId: ctx.jobId,
        target,
        step: stored,
        signal: ctx.signal,
        ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
        ...(ctx.withActiveTransaction ? { withActiveTransaction: ctx.withActiveTransaction } : {}),
      };
      let check: RepairStepCheck;
      try {
        check = await definition.check(stepCtx);
      } catch (error) {
        check = { state: "refused", reason: safeMessage(error) };
      }
      if (check.state === "already_done") {
        const result = check.result;
        await persist(async (db, audit) => {
          await updateStep(db, step.ordinal, {
            status: "already_done",
            result: JSON.stringify(result),
            finished_at: nowIso(),
          });
          await audit("integrity.repair.step", {
            findingClass: row.finding_class,
            step: step.ordinal,
            kind: step.kind,
            status: "already_done",
          });
        });
        continue;
      }
      if (check.state === "blocked") {
        const reason = check.reason;
        await persist(async (_db, audit) =>
          audit("integrity.repair.suppressed", {
            findingClass: row.finding_class,
            step: step.ordinal,
            reason,
          })
        );
        return { planId, status: "suppressed", step: step.ordinal };
      }
      if (check.state === "refused") {
        await refuse(step.ordinal, check.reason);
        return { planId, status: "refused", step: step.ordinal };
      }
      const startedAt = nowIso();
      await persist(async (db) =>
        updateStep(db, step.ordinal, {
          status: "running",
          attempts: step.attempts + 1,
          started_at: startedAt,
          error: null,
        })
      );
      stepCtx.step = { ...stored, status: "running", attempts: step.attempts + 1, startedAt };
      try {
        // Filesystem/external effects never run inside the runner's metadata transaction.
        const result = await definition.execute(stepCtx);
        await persist(async (db, audit) => {
          await updateStep(db, step.ordinal, {
            status: "done",
            result: JSON.stringify(result),
            finished_at: nowIso(),
          });
          await audit("integrity.repair.step", {
            findingClass: row.finding_class,
            step: step.ordinal,
            kind: step.kind,
            status: "done",
            result,
          });
        });
      } catch (error) {
        if (error instanceof RepairStepBlockedError) {
          await persist(async (db, audit) => {
            await updateStep(db, step.ordinal, { status: "pending", error: error.message });
            await audit("integrity.repair.suppressed", {
              findingClass: row.finding_class,
              step: step.ordinal,
              reason: error.message,
            });
          });
          return { planId, status: "suppressed", step: step.ordinal };
        }
        if (error instanceof RepairStepRefusedError) {
          await refuse(step.ordinal, safeMessage(error));
          return { planId, status: "refused", step: step.ordinal };
        }
        await persist(async (db, audit) => {
          await updateStep(db, step.ordinal, {
            status: "failed",
            error: safeMessage(error),
            finished_at: nowIso(),
          });
          await updatePlan(db, { status: "failed", refusal: safeMessage(error) });
          await audit("integrity.repair.failed", {
            findingClass: row.finding_class,
            step: step.ordinal,
            reason: safeMessage(error),
          });
        });
        return { planId, status: "failed", step: step.ordinal };
      }
    }
    await persist(async (db, audit) => {
      await updatePlan(db, { status: "completed", completed_at: nowIso() });
      await audit("integrity.repair.completed", {
        findingClass: row.finding_class,
        steps: steps.length,
      });
    });
    return { planId, status: "completed" };
  }

  async #audit(
    type: string,
    planId: string,
    correlationId: string,
    resourceRef: string | null,
    payload: Record<string, unknown>
  ) {
    await this.deps.appendEvent(type, {
      correlationId,
      ...(resourceRef ? { resourceRef } : {}),
      payload: { version: 1, planId, ...payload },
    });
  }
}
