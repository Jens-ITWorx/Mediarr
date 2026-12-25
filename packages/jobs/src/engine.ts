import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Db, JobsTable, JobStatus } from "@mediarr/database";
import { currentActorId, nowIso, runAsActor, sql } from "@mediarr/database";
import type { WorkloadName } from "./governor.js";
import {
  registerPrivacyCorrelation,
  type PrivacyClassifier,
  type PrivacyRegistrationListener,
} from "./privacy.js";

export interface JobContext {
  jobId: string;
  correlationId: string;
  payload: unknown;
  /** aborts on cancellation request or timeout — long handlers must observe it */
  signal: AbortSignal;
  /** This execution's 1-based attempt and the job's attempt budget (absent in synthetic contexts). */
  attempt?: number;
  maxAttempts?: number;
  /** Fresh execution fence; a supplied transaction retains the job/resource locks through its commit. */
  assertActive?(transaction?: Db): Promise<void>;
  /** Persist an intent/continuation under a locked, current execution-generation fence. */
  withActiveTransaction?<T>(work: (db: Db) => Promise<T>): Promise<T>;
  setProgress(current: number, total: number | null, unit?: string, phase?: string): Promise<void>;
  setPhase(phase: string): Promise<void>;
  /** Optional for synthetic contexts; real workers persist partial results under their lease fence. */
  checkpointResult?(result: unknown): Promise<void>;
  enqueueChild(type: string, payload: unknown, options?: EnqueueOptions): Promise<string>;
}

export type JobHandler = (ctx: JobContext) => Promise<unknown>;

export interface HandlerOptions {
  /** max simultaneously running jobs of this type (default: unlimited within worker slots) */
  concurrency?: number;
}

export interface EnqueueOptions {
  priority?: number;
  idempotencyKey?: string;
  resourceRef?: string;
  maxAttempts?: number;
  backoffBaseMs?: number;
  timeoutMs?: number;
  runAt?: string;
  parentJobId?: string;
  correlationId?: string;
  /** resource-governance workload classification override (M31); defaults from the type map */
  workload?: WorkloadName;
  /** SN098: the person on whose behalf the job runs; defaults to the current actor context. */
  actorUserId?: string | null;
}

export interface JobEngineOptions {
  /** worker identity recorded on leases */
  workerId?: string;
  /** claim-poll interval */
  pollMs?: number;
  /** lease duration; heartbeats extend it */
  leaseMs?: number;
  /**
   * How often the poll loop looks for expired leases. Defaults to a quarter of the lease, at most
   * 5 s and never faster than the poll: a lease is 60 s, so checking every 500 ms poll found nothing
   * almost every time while costing two queries per tick.
   */
  recoveryIntervalMs?: number;
  /** total simultaneous running jobs */
  maxConcurrent?: number;
  /** M31 resource-governance admission layer (optional) */
  governor?: ResourceAdmission;
}

type AdmProfile = { workload: string; resourceClass: string; keys: string[] };
/** The admission surface the engine consults (implemented by ResourceGovernor). `exec` is the claim
 * transaction so admission + lease insertion happen atomically with the job claim (R1.4). */
export interface ResourceAdmission {
  /** SQL ordering over the entire due queue, including live workload policy and job priority. */
  schedulingPriority?(): ReturnType<typeof sql<number>>;
  profileFor(job: JobsTable): AdmProfile;
  lockForAdmission(exec: Db): Promise<void>;
  /**
   * Bound row-lock waits in a non-admission write transaction (heartbeat, completion) without
   * taking the global admission lock (A10). On PostgreSQL a wait past the bound raises 55P03,
   * which the engine retries; SQLite serializes writers, so this is a no-op there.
   */
  boundLockWait?(exec: Db): Promise<void>;
  /**
   * A7 — conservative claim pre-filter: jobs the governor would certainly refuse right now
   * (workload at its concurrency cap with no aging headroom, capacity reserved for interactive
   * work). Applied to the candidate query so refused work is not fetched and re-admitted every
   * poll; admission inside the claim transaction still decides every claim.
   */
  claimFilter?(at: Date): Promise<{
    exclude: ReturnType<typeof sql<boolean>>;
    refusals: { when: ReturnType<typeof sql<boolean>>; reason: string }[];
  } | null>;
  admit(
    job: JobsTable,
    at?: Date,
    exec?: Db
  ): Promise<{ admit: boolean; reason: string | null; profile: AdmProfile }>;
  acquireLease(
    jobId: string,
    profile: AdmProfile,
    exec?: Db,
    executionGeneration?: number
  ): Promise<string>;
  heartbeatIntervalMs(): number;
  /** extend a SPECIFIC lease by id (never by jobId — a stale worker must not extend the new lease) */
  heartbeat(leaseId: string, exec?: Db): Promise<boolean>;
  release(jobId: string): Promise<void>;
  releaseLease(leaseId: string): Promise<void>;
  recoverStale(): Promise<number>;
}

/** One local execution. `halted`: this worker no longer renews its lease (stop drained / grace over). */
interface RunningExecution {
  abort: AbortController;
  halted: boolean;
}

/** A6/A8: consecutive abandoned executions before a job fails with ABANDONED. */
export const MAX_CONSECUTIVE_ABANDONMENTS = 3;

/** Refused candidate pages (10 each) one claim may walk inside a single poll tick (A7). */
const MAX_CLAIM_PAGES_PER_TICK = 20;

/** Consecutive-abandonment count recorded in a recovered job's `error` JSON (A8). */
function abandonmentsOf(error: string | null): number {
  if (!error) return 0;
  try {
    const parsed = JSON.parse(error) as { code?: unknown; abandonments?: unknown };
    return parsed.code === "ABANDONED_RECOVERED" && typeof parsed.abandonments === "number"
      ? parsed.abandonments
      : 0;
  } catch {
    return 0;
  }
}

/** A job claimed for execution, with the fencing generation + the resource lease it holds. */
interface ClaimedJob {
  job: JobsTable;
  generation: number;
  leaseId: string | null;
}

export interface JobChange {
  jobId: string;
  type: string;
  status: JobStatus;
  phase: string | null;
  progressCurrent: number | null;
  progressTotal: number | null;
  correlationId: string;
  resourceRef: string | null;
}

/**
 * SQL-backed durable job engine. All execution state lives in the `jobs` table — restart-safe by
 * construction (the donor's in-memory jobRegistry failure mode is the anti-goal). Claims are
 * atomic single-row UPDATEs guarded by status+lease, so multiple workers (or a restarted one)
 * cannot double-run a job while a lease is live; abandoned leases are recovered on start and
 * periodically.
 */
export class JobEngine {
  readonly #db: Db;
  readonly #handlers = new Map<string, { handler: JobHandler; options: HandlerOptions }>();
  readonly #running = new Map<string, RunningExecution>();
  readonly #workerId: string;
  readonly #pollMs: number;
  readonly #leaseMs: number;
  readonly #recoveryIntervalMs: number;
  #lastRecoveryAt = 0;
  readonly #maxConcurrent: number;
  readonly #governor: ResourceAdmission | undefined;
  #privacyClassifier: PrivacyClassifier | null = null;
  #privacyListener: PrivacyRegistrationListener | null = null;
  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  /** the poll iteration currently touching the DB — stop() awaits it so no query outlives stop(). */
  #activeTick: Promise<void> = Promise.resolve();
  #lastTickAt: Date | null = null;
  /** Continue past refused pages without scanning an unbounded queue in one poll. */
  #claimCursor: { priority: number; queuedAt: string; id: string } | null = null;
  /** emits "change" (JobChange) on every status/progress transition — feeds SSE */
  readonly changes = new EventEmitter();

  constructor(db: Db, options: JobEngineOptions = {}) {
    this.#db = db;
    this.#workerId = options.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.#pollMs = options.pollMs ?? 500;
    this.#leaseMs = options.leaseMs ?? 60_000;
    this.#recoveryIntervalMs =
      options.recoveryIntervalMs ??
      Math.max(this.#pollMs, Math.min(5_000, Math.floor(this.#leaseMs / 4)));
    this.#maxConcurrent = options.maxConcurrent ?? 5;
    this.#governor = options.governor;
  }

  /** True when a handler is registered for this job type (introspection). */
  /** Liveness evidence for health checks: when the poll loop last completed an iteration. */
  get lastTickAt(): Date | null {
    return this.#lastTickAt;
  }

  /** True between start() and stop(). */
  get isRunning(): boolean {
    return !this.#stopped;
  }

  get pollMs(): number {
    return this.#pollMs;
  }

  hasHandler(type: string): boolean {
    return this.#handlers.has(type);
  }

  /**
   * Classifies enqueued work into a privacy scope (adult domain). A classified job registers its
   * correlation in `privacy_correlations` in the same transaction as the job row, so every row
   * later sharing that correlation is hidden from users outside the scope.
   */
  setPrivacyClassifier(
    classifier: PrivacyClassifier | null,
    onRegistered: PrivacyRegistrationListener | null = null
  ): void {
    this.#privacyClassifier = classifier;
    this.#privacyListener = onRegistered;
  }

  registerHandler(type: string, handler: JobHandler, options: HandlerOptions = {}): void {
    if (this.#handlers.has(type)) throw new Error(`Handler for "${type}" already registered`);
    this.#handlers.set(type, { handler, options });
  }

  /** Returns the id of the ACTIVE (queued|running) job for a key, if any. */
  async #activeByKey(type: string, key: string, db = this.#db): Promise<string | null> {
    const row = await db
      .selectFrom("jobs")
      .select(["id"])
      .where("type", "=", type)
      .where("idempotency_key", "=", key)
      .where("status", "in", ["queued", "running"])
      .executeTakeFirst();
    return row?.id ?? null;
  }

  async enqueue(type: string, payload: unknown, options: EnqueueOptions = {}): Promise<string> {
    return (await this.enqueueWithOutcome(type, payload, options)).id;
  }

  /** Report durable registration separately from an active idempotency-key reuse. */
  async enqueueWithOutcome(
    type: string,
    payload: unknown,
    options: EnqueueOptions = {}
  ): Promise<{ id: string; disposition: "queued" | "reused" }> {
    const registration = await this.#register(this.#db, type, payload, options);
    if (registration.disposition === "queued")
      await this.#emitChange(registration.id).catch(() => undefined);
    return registration;
  }

  /** Commit an owning intent/ledger and its job together. Polling discovers it after commit;
   * no change notification is emitted for a row that might still be rolled back. */
  async enqueueInTransaction(
    db: Db,
    type: string,
    payload: unknown,
    options: EnqueueOptions = {}
  ): Promise<{ id: string; disposition: "queued" | "reused" }> {
    if (!db.isTransaction) throw new Error("Job registration requires an owning transaction");
    return this.#register(db, type, payload, options);
  }

  async #register(
    db: Db,
    type: string,
    payload: unknown,
    options: EnqueueOptions
  ): Promise<{ id: string; disposition: "queued" | "reused" }> {
    // fast path — an already-active job with this key
    if (options.idempotencyKey) {
      const existing = await this.#activeByKey(type, options.idempotencyKey, db);
      if (existing) return { id: existing, disposition: "reused" };
    }

    const privacy = this.#privacyClassifier?.(options.resourceRef, type) ?? null;
    // A classified job and its privacy registration commit together or not at all.
    if (privacy && !db.isTransaction)
      return db.transaction().execute((trx) => this.#register(trx, type, payload, options));

    const id = randomUUID();
    const now = nowIso();
    const correlationId = options.correlationId ?? randomUUID();
    const insert = db.insertInto("jobs").values({
      id,
      type,
      status: "queued",
      priority: options.priority ?? 0,
      resource_ref: options.resourceRef ?? null,
      payload: JSON.stringify(payload ?? null),
      idempotency_key: options.idempotencyKey ?? null,
      attempt: 0,
      max_attempts: options.maxAttempts ?? 3,
      backoff_base_ms: options.backoffBaseMs ?? 5_000,
      run_at: options.runAt ?? now,
      timeout_ms: options.timeoutMs ?? null,
      queued_at: now,
      started_at: null,
      finished_at: null,
      lease_expires_at: null,
      heartbeat_at: null,
      worker_id: null,
      cancel_requested: 0,
      parent_job_id: options.parentJobId ?? null,
      progress_current: null,
      progress_total: null,
      progress_unit: null,
      phase: null,
      result: null,
      error: null,
      correlation_id: correlationId,
      workload: options.workload ?? null,
      waiting_reason: null,
      execution_generation: 0,
      actor_user_id: options.actorUserId !== undefined ? options.actorUserId : currentActorId(),
    });
    // DO NOTHING keeps a PostgreSQL transaction usable when an active-key race is lost.
    const inserted = await insert
      .onConflict((oc) => oc.doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!inserted) {
      if (options.idempotencyKey) {
        const winner = await this.#activeByKey(type, options.idempotencyKey, db);
        if (winner) return { id: winner, disposition: "reused" };
      }
      throw new Error("Job registration conflicted without an active idempotency-key winner");
    }
    if (privacy) {
      await registerPrivacyCorrelation(db, correlationId, privacy);
      this.#privacyListener?.(correlationId, privacy);
    }
    return { id, disposition: "queued" };
  }

  /** Cancels a queued job immediately; flags a running job (its signal aborts on next poll). */
  async requestCancel(jobId: string): Promise<void> {
    const cancelledQueued = await this.#db
      .updateTable("jobs")
      .set({ status: "cancelled", finished_at: nowIso(), cancel_requested: 1, waiting_reason: null })
      .where("id", "=", jobId)
      .where("status", "=", "queued")
      .executeTakeFirst();
    if (Number(cancelledQueued.numUpdatedRows) > 0) {
      await this.#emitChange(jobId);
      return;
    }
    await this.#db
      .updateTable("jobs")
      .set({ cancel_requested: 1 })
      .where("id", "=", jobId)
      .where("status", "=", "running")
      .execute();
  }

  async get(jobId: string): Promise<JobsTable | undefined> {
    return this.#db.selectFrom("jobs").selectAll().where("id", "=", jobId).executeTakeFirst();
  }

  async start(): Promise<void> {
    this.#stopped = false;
    await this.recoverAbandoned();
    const tick = async (): Promise<void> => {
      if (this.#stopped) return;
      // Track THIS iteration's DB work so stop() can await it — otherwise an in-flight #claimOne
      // transaction (its admission lock wait bounded by the governor's lock_timeout) can outlive stop()
      // and hold a connection into teardown, hanging pool.end() / racing a DROP DATABASE.
      this.#activeTick = (async () => {
        try {
          await this.#watchRunning();
          await this.#claimLoop();
        } catch {
          // engine loop must never die; failures surface per-job
        }
        this.#lastTickAt = new Date();
      })();
      await this.#activeTick;
      if (!this.#stopped)
        this.#timer = setTimeout(() => void runAsActor(null, () => tick()), this.#pollMs);
    };
    // The poll loop is system work, even when start() is reached from a signed-in request.
    await runAsActor(null, () => tick());
  }

  /** Stops claiming and aborts in-flight handlers (their leases let another worker recover). */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const { abort } of this.#running.values()) abort.abort(new EngineStoppingError());
    // wait for any in-flight poll iteration to finish its DB work FIRST, so no claim query outlives
    // stop() to hold a connection into teardown (bounded by the governor's admission lock_timeout).
    await this.#activeTick.catch(() => undefined);
    // graceful drain: wait for in-flight handlers to run their finalizers (release lease, emit change)
    // so a caller that stops then tears down the DB cannot race an in-flight write.
    const deadline = Date.now() + 10_000;
    while (this.#running.size > 0 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    // Past the drain, this worker is going away: let any still-running execution's lease lapse so
    // another worker can recover it, exactly as after a process exit.
    // The flag is per execution, so a later start() never revives a stuck pre-stop handler.
    for (const execution of this.#running.values()) execution.halted = true;
  }

  /**
   * Recovers running jobs whose lease expired (worker died). Runs at start + every poll. An
   * abandonment is not a handler failure and does not consume `max_attempts` (journaled jobs with
   * maxAttempts 1 must resume after a restart). Consecutive abandonments are counted in the
   * recovered job's `error` JSON instead (A8): the first one (a restart/deploy) requeues at once,
   * the next waits an exponential backoff, and the MAX_CONSECUTIVE_ABANDONMENTS-th fails the job
   * with code ABANDONED so a job that crashes its worker cannot loop forever. Any other outcome
   * (handler failure, deferral) rewrites `error` and so resets the count.
   */
  async recoverAbandoned(): Promise<number> {
    const now = nowIso();
    const expired = await this.#db
      .selectFrom("jobs")
      .select(["id", "error", "backoff_base_ms", "execution_generation"])
      .where("status", "=", "running")
      .where("lease_expires_at", "<", now)
      .orderBy("lease_expires_at")
      .limit(100)
      .execute();
    let recovered = 0;
    for (const row of expired) {
      const abandonments = abandonmentsOf(row.error) + 1;
      const exhausted = abandonments >= MAX_CONSECUTIVE_ABANDONMENTS;
      // One abandonment (a restart/deploy) resumes at once; repeated ones back off exponentially.
      const backoff = abandonments <= 1 ? 0 : row.backoff_base_ms * 2 ** (abandonments - 2);
      const jitter = backoff > 0 ? Math.floor(Math.random() * Math.min(1000, backoff)) : 0;
      const result = await this.#db
        .updateTable("jobs")
        .set(
          exhausted
            ? {
                status: "failed",
                finished_at: nowIso(),
                worker_id: null,
                lease_expires_at: null,
                phase: "abandoned lease, attempts exhausted",
                error: JSON.stringify({
                  message: "abandoned lease, attempts exhausted",
                  code: "ABANDONED",
                  abandonments,
                }),
              }
            : {
                status: "queued",
                // The claim spent an attempt; an abandonment hands it back (not a handler failure).
                attempt: sql<number>`case when attempt > 0 then attempt - 1 else 0 end`,
                worker_id: null,
                lease_expires_at: null,
                started_at: null,
                run_at: new Date(Date.now() + backoff + jitter).toISOString(),
                phase: "recovered after abandoned lease",
                error: JSON.stringify({
                  message: "recovered after abandoned lease",
                  code: "ABANDONED_RECOVERED",
                  abandonments,
                }),
              }
        )
        .where("id", "=", row.id)
        .where("status", "=", "running")
        .where("execution_generation", "=", row.execution_generation)
        .where("lease_expires_at", "<", now)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows ?? 0) !== 1) continue;
      recovered++;
      await this.#emitChange(row.id).catch(() => undefined);
    }
    // M31: reclaim resource leases whose owning worker died, so slots never leak
    if (this.#governor) await this.#governor.recoverStale().catch(() => undefined);
    return recovered;
  }

  /** Lease recovery from the poll loop, throttled to #recoveryIntervalMs. */
  async #recoverWhenDue(): Promise<void> {
    const now = Date.now();
    if (now - this.#lastRecoveryAt < this.#recoveryIntervalMs) return;
    this.#lastRecoveryAt = now;
    await this.recoverAbandoned();
  }

  async #watchRunning(): Promise<void> {
    if (this.#running.size === 0) {
      await this.#recoverWhenDue();
      return;
    }
    const ids = [...this.#running.keys()];
    const rows = await this.#db
      .selectFrom("jobs")
      .select(["id", "cancel_requested", "started_at", "timeout_ms"])
      .where("id", "in", ids)
      .execute();
    const now = Date.now();
    for (const row of rows) {
      const local = this.#running.get(row.id);
      if (!local) continue;
      if (row.cancel_requested === 1) {
        local.abort.abort(new CancelledError());
      } else if (
        row.timeout_ms != null &&
        row.started_at &&
        now - new Date(row.started_at).getTime() > row.timeout_ms
      ) {
        local.abort.abort(new TimeoutError(row.timeout_ms));
      }
    }
    await this.#recoverWhenDue();
  }

  async #claimLoop(): Promise<void> {
    // A7 review: a cursor never outlives one tick, so newly queued higher-priority work (or a
    // retried job keeping its original queued_at) is considered first on every poll.
    this.#claimCursor = null;
    while (!this.#stopped && this.#running.size < this.#maxConcurrent) {
      const claimed = await this.#claimOne();
      if (!claimed) return;
      if (this.#stopped) {
        await this.#returnUnstartedClaim(claimed);
        return;
      }
      // fire-and-forget; per-job failures are handled inside #execute — guard the boundary so a residual
      // (e.g. a write racing pool teardown) can never become an unhandled rejection.
      void this.#execute(claimed).catch(() => undefined);
    }
  }

  /**
   * Atomically claim ONE due job. Admission (governor), the claim status-flip (with an execution-
   * generation bump for fencing) and the resource-lease insertion happen inside ONE DB transaction —
   * so two workers can never both claim the same job, oversubscribe a resource pool, or run a job that
   * was refused. On PostgreSQL a transaction advisory lock serializes the admission decision; on SQLite
   * the single-writer transaction serializes it. A refused candidate records WHY it waits and is skipped.
   */
  /** Handler types whose per-type concurrency is already saturated by running jobs (A7). */
  async #saturatedTypes(): Promise<Set<string>> {
    const limited: string[] = [];
    for (const [type, reg] of this.#handlers)
      if (reg.options.concurrency != null) limited.push(type);
    const saturated = new Set<string>();
    if (!limited.length) return saturated;
    const rows = await this.#db
      .selectFrom("jobs")
      .select((eb) => ["type", eb.fn.countAll<number>().as("n")])
      .where("status", "=", "running")
      .where("type", "in", limited)
      .groupBy("type")
      .execute();
    // Missing groups have zero running jobs. Preserve explicitly disabled types.
    for (const type of limited)
      if (this.#handlers.get(type)!.options.concurrency! <= 0) saturated.add(type);
    for (const row of rows)
      if (Number(row.n) >= this.#handlers.get(row.type)!.options.concurrency!) saturated.add(row.type);
    return saturated;
  }

  /**
   * Keep "why is this waiting" truthful for work the pre-filter skips: each refusal class writes
   * its reason only to due queued rows whose recorded reason differs (checked with a read first),
   * so a steady state performs no writes at all.
   */
  async #recordRefusals(
    types: string[],
    now: string,
    refusals: { when: ReturnType<typeof sql<boolean>>; reason: string }[]
  ): Promise<void> {
    const earlier: ReturnType<typeof sql<boolean>>[] = [];
    for (const refusal of refusals) {
      const scope = earlier.length
        ? sql<boolean>`(${refusal.when}) and not (${sql.join(earlier, sql` or `)})`
        : refusal.when;
      earlier.push(refusal.when);
      const pending = await this.#db
        .selectFrom("jobs")
        .select("id")
        .where("status", "=", "queued")
        .where("run_at", "<=", now)
        .where("type", "in", types)
        .where(scope)
        .where((eb) =>
          eb.or([eb("waiting_reason", "is", null), eb("waiting_reason", "!=", refusal.reason)])
        )
        .limit(1)
        .executeTakeFirst();
      if (!pending) continue;
      await this.#db
        .updateTable("jobs")
        .set({ waiting_reason: refusal.reason })
        .where("status", "=", "queued")
        .where("run_at", "<=", now)
        .where("type", "in", types)
        .where(scope)
        .where((eb) =>
          eb.or([eb("waiting_reason", "is", null), eb("waiting_reason", "!=", refusal.reason)])
        )
        .execute();
    }
  }

  async #claimOne(): Promise<ClaimedJob | null> {
    const now = nowIso();
    // A22 — an idle engine polls every 500 ms. One index probe on jobs_claim_idx (status, run_at)
    // skips the saturation counts, governor pre-filter and the CASE-ordered claim scan entirely
    // while nothing is due.
    const due = await this.#db
      .selectFrom("jobs")
      .select("id")
      .where("status", "=", "queued")
      .where("run_at", "<=", now)
      .limit(1)
      .executeTakeFirst();
    if (!due) return null;
    const priority = this.#governor?.schedulingPriority?.() ?? sql<number>`priority`;
    // A7: work that would certainly be refused (saturated handler type or governor workload) is
    // not fetched at all, so it neither churns admission transactions nor rewrites its waiting
    // reason every poll. Admission inside the claim transaction remains authoritative.
    const saturated = await this.#saturatedTypes();
    const types: string[] = [];
    for (const type of this.#handlers.keys()) if (!saturated.has(type)) types.push(type);
    if (types.length === 0) return null;
    const governorFilter = (await this.#governor?.claimFilter?.(new Date())) ?? null;
    if (governorFilter) await this.#recordRefusals(types, now, governorFilter.refusals);
    // Walk refused pages within this tick (bounded); the cursor is reset at every tick start.
    for (let page = 0; page < MAX_CLAIM_PAGES_PER_TICK; page++) {
      let query = this.#db
        .selectFrom("jobs")
        .select(["id", "queued_at", priority.as("effective_priority")])
        .where("status", "=", "queued")
        .where("run_at", "<=", now)
        .where("type", "in", types)
        .orderBy(priority, "desc")
        .orderBy("queued_at", "asc")
        .orderBy("id", "asc");
      if (governorFilter) query = query.where(governorFilter.exclude);
      const cursor = this.#claimCursor;
      if (cursor) {
        query = query.where((eb) =>
          eb.or([
            eb(priority, "<", cursor.priority),
            eb.and([eb(priority, "=", cursor.priority), eb("queued_at", ">", cursor.queuedAt)]),
            eb.and([
              eb(priority, "=", cursor.priority),
              eb("queued_at", "=", cursor.queuedAt),
              eb("id", ">", cursor.id),
            ]),
          ])
        );
      }
      const candidates = await query.limit(10).execute();
      const last = candidates.at(-1);
      // A completed pass wraps back to newly queued work and changed policy priorities.
      this.#claimCursor =
        candidates.length === 10 && last
          ? { priority: Number(last.effective_priority), queuedAt: last.queued_at, id: last.id }
          : null;

      for (const candidate of candidates) {
        if (this.#stopped) return null;
        let claimed: ClaimedJob | null;
        try {
          claimed = await this.#db
            .transaction()
            .execute(async (trx): Promise<ClaimedJob | null> => {
              if (this.#governor) await this.#governor.lockForAdmission(trx as unknown as Db);
              // re-read inside the txn under the admission lock — the authoritative claim view
              const job = await trx
                .selectFrom("jobs")
                .selectAll()
                .where("id", "=", candidate.id)
                .where("status", "=", "queued")
                .executeTakeFirst();
              if (!job) return null;
              const reg = this.#handlers.get(job.type);
              if (!reg) return null;

              // per-type concurrency (now inside the serialized admission boundary → no count→claim race)
              if (reg.options.concurrency != null) {
                const count = await trx
                  .selectFrom("jobs")
                  .select((eb) => eb.fn.countAll<number>().as("n"))
                  .where("type", "=", job.type)
                  .where("status", "=", "running")
                  .executeTakeFirstOrThrow();
                if (Number(count.n) >= reg.options.concurrency) return null;
              }

              let profile: AdmProfile | null = null;
              if (this.#governor) {
                const decision = await this.#governor.admit(job, new Date(), trx as unknown as Db);
                if (!decision.admit) {
                  // A7: only write when the explanation actually changed (SQLite write amplification).
                  if (
                    job.waiting_reason !== decision.reason ||
                    job.workload !== decision.profile.workload
                  )
                    await trx
                      .updateTable("jobs")
                      .set({ waiting_reason: decision.reason, workload: decision.profile.workload })
                      .where("id", "=", job.id)
                      .where("status", "=", "queued")
                      .execute();
                  return null;
                }
                profile = decision.profile;
              }

              const generation = job.execution_generation + 1;
              const res = await trx
                .updateTable("jobs")
                .set({
                  status: "running",
                  worker_id: this.#workerId,
                  started_at: now,
                  lease_expires_at: new Date(Date.now() + this.#leaseMs).toISOString(),
                  heartbeat_at: now,
                  attempt: job.attempt + 1,
                  waiting_reason: null,
                  execution_generation: generation,
                  ...(profile ? { workload: profile.workload } : {}),
                })
                .where("id", "=", job.id)
                .where("status", "=", "queued")
                .where("execution_generation", "=", job.execution_generation) // fence the claim
                .executeTakeFirst();
              if (Number(res.numUpdatedRows) !== 1) return null;
              const leaseId =
                this.#governor && profile
                  ? await this.#governor.acquireLease(
                      job.id,
                      profile,
                      trx as unknown as Db,
                      generation
                    )
                  : null;
              return {
                job: {
                  ...job,
                  status: "running",
                  execution_generation: generation,
                  attempt: job.attempt + 1,
                },
                generation,
                leaseId,
              };
            });
        } catch (err) {
          // admission-lock contention timed out (Postgres 55P03 lock_not_available) → don't hang this
          // worker on a stuck holder; skip this candidate and let the next poll retry.
          if ((err as { code?: string })?.code === "55P03") return null;
          throw err;
        }
        if (claimed) {
          // A7: continue this pass AFTER the claimed job instead of re-walking (and re-admitting)
          // the refused head of the queue for every further free slot.
          this.#claimCursor = {
            priority: Number(candidate.effective_priority),
            queuedAt: candidate.queued_at,
            id: candidate.id,
          };
          return claimed;
        }
      }
      // A short page means the pass reached the end of the due queue.
      if (!this.#claimCursor) return null;
    }
    return null;
  }

  /** Return an unstarted or cooperatively interrupted shutdown claim without spending a failure
   * attempt; retain its generation fence and release only its own resource lease. */
  async #returnUnstartedClaim(claimed: ClaimedJob): Promise<void> {
    await this.#db
      .updateTable("jobs")
      .set({
        status: sql<JobStatus>`case when cancel_requested = 1 then 'cancelled' else 'queued' end`,
        finished_at: sql<
          string | null
        >`case when cancel_requested = 1 then ${nowIso()} else null end`,
        attempt: Math.max(0, claimed.job.attempt - 1),
        worker_id: null,
        started_at: null,
        heartbeat_at: null,
        lease_expires_at: null,
      })
      .where("id", "=", claimed.job.id)
      .where("status", "=", "running")
      .where("worker_id", "=", this.#workerId)
      .where("execution_generation", "=", claimed.generation)
      .execute();
    if (this.#governor && claimed.leaseId) await this.#governor.releaseLease(claimed.leaseId);
    await this.#emitChange(claimed.job.id);
  }

  async #execute(claimed: ClaimedJob): Promise<void> {
    const job = claimed.job;
    const generation = claimed.generation;
    const leaseId = claimed.leaseId;
    const reg = this.#handlers.get(job.type);
    if (!reg) return;
    const abort = new AbortController();
    const execution: RunningExecution = { abort, halted: false };
    this.#running.set(job.id, execution);
    // Only this execution's own entry is ever removed (the same job may be reclaimed locally).
    const releaseSlot = () => {
      if (this.#running.get(job.id) === execution) this.#running.delete(job.id);
    };
    // A9 review: after a cancel/timeout the handler gets a grace of two lease periods to observe
    // its signal. Past that, this worker stops renewing, gives back the governor lease and its
    // slot, and lets the job lease lapse so abandoned-lease recovery takes over.
    let abortedAt: number | null = null;
    abort.signal.addEventListener("abort", () => (abortedAt = Date.now()), { once: true });
    const graceMs = 2 * this.#leaseMs;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    const abandonExecution = () => {
      if (execution.halted) return;
      execution.halted = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (this.#governor && leaseId)
        void this.#governor.releaseLease(leaseId).catch(() => undefined);
      releaseSlot();
    };
    // Start the read immediately; renewal is installed before awaiting its notification.
    // Observe rejection immediately too, even if connection contention delays initial renewal.
    const notification = this.#emitChange(job.id).catch((err: unknown) => {
      abort.abort(err);
    });

    // every execution-state write is fenced by the generation this worker claimed (R1.1): a stale
    // worker whose job was reclaimed (its generation superseded) matches 0 rows and cannot mutate the
    // newer execution.
    // A9: renewal keeps the lease alive while the handler winds down after a cancel/timeout abort
    // (otherwise another worker could reclaim it mid-run) — bounded by the grace above. A lost
    // lease, the grace deadline or a drained stop() ends renewal.
    let leaseLost = false;
    const renew = async () => {
      // A10: row fencing (generation + lease expiry) makes the global admission lock unnecessary
      // here; a bounded row-lock wait that times out (55P03) is retried on the next beat.
      try {
        await this.#db.transaction().execute(async (trx) => {
          await this.#governor?.boundLockWait?.(trx as unknown as Db);
          // Obtain the writer lock BEFORE taking the expiry clock: a row-lock wait must not
          // let an old timestamp revive an execution that expired during that wait.
          await trx
            .updateTable("jobs")
            .set({ execution_generation: generation })
            .where("id", "=", job.id)
            .where("status", "=", "running")
            .where("execution_generation", "=", generation)
            .execute();
          const now = nowIso();
          const completion = await trx
            .updateTable("jobs")
            .set({
              heartbeat_at: now,
              lease_expires_at: new Date(Date.now() + this.#leaseMs).toISOString(),
            })
            .where("id", "=", job.id)
            .where("status", "=", "running")
            .where("execution_generation", "=", generation)
            .where("lease_expires_at", ">", now)
            .executeTakeFirst();
          if (Number(completion.numUpdatedRows) !== 1)
            throw new Error("Job execution lease was lost");
          if (
            this.#governor &&
            leaseId &&
            !(await this.#governor.heartbeat(leaseId, trx as unknown as Db))
          ) {
            throw new Error("Job resource lease was lost");
          }
        });
      } catch (error) {
        if (isLockTimeout(error)) return; // still fenced; the next beat retries the write
        throw error;
      }
    };
    // Start before notification I/O; one coordinated renewal at a time, at the shorter lease cadence.
    let heartbeatTask: Promise<void> | null = null;
    const beginRenewal = () => {
      if (heartbeatTask || execution.halted) return;
      // Check the deadline even when a failed renewal has already marked the lease lost.
      // A stubborn handler can ignore the resulting abort and never reach its finalizer.
      if (abortedAt !== null && Date.now() - abortedAt > graceMs) {
        abandonExecution();
        return;
      }
      if (leaseLost) return;
      heartbeatTask = renew()
        .catch((err: unknown) => {
          leaseLost = true;
          abort.abort(err);
        })
        .finally(() => {
          heartbeatTask = null;
        });
    };
    beginRenewal();
    const heartbeat: NodeJS.Timeout = (heartbeatTimer = setInterval(
      beginRenewal,
      Math.min(
        Math.max(1, Math.floor(this.#leaseMs / 3)),
        this.#governor?.heartbeatIntervalMs() ?? Infinity
      )
    ));

    const assertOwnership = async (checkAbort = true, connection: Db = this.#db) => {
      if (checkAbort) abort.signal.throwIfAborted();
      if (connection.isTransaction) {
        // Acquire both locks before reading the clock; either admission can outlive the job lease.
        await connection
          .updateTable("jobs")
          .set({ execution_generation: sql.ref("execution_generation") })
          .where("id", "=", job.id)
          .where("execution_generation", "=", generation)
          .execute();
        if (leaseId) {
          await connection
            .updateTable("resource_leases")
            .set({ execution_generation: sql.ref("execution_generation") })
            .where("id", "=", leaseId)
            .where("job_id", "=", job.id)
            .where("execution_generation", "=", generation)
            .execute();
        }
      }
      const admittedAt = nowIso();
      const current = await connection
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", job.id)
        .where("status", "=", "running")
        .where("execution_generation", "=", generation)
        .where("cancel_requested", "=", 0)
        .where("lease_expires_at", ">", admittedAt)
        .executeTakeFirst();
      if (!current) throw new Error("Job execution is cancelled, expired or superseded");
      if (leaseId) {
        const resource = await connection
          .selectFrom("resource_leases")
          .select("id")
          .where("id", "=", leaseId)
          .where("job_id", "=", job.id)
          .where("execution_generation", "=", generation)
          .where("released_at", "is", null)
          .where("expires_at", ">", admittedAt)
          .executeTakeFirst();
        if (!resource) throw new Error("Job resource lease was lost");
      }
      if (checkAbort) abort.signal.throwIfAborted();
    };
    // Last known projection of this execution, for change events emitted without a re-read.
    const live: JobChange = {
      jobId: job.id,
      type: job.type,
      status: "running",
      phase: job.phase,
      progressCurrent: job.progress_current,
      progressTotal: job.progress_total,
      correlationId: job.correlation_id,
      resourceRef: job.resource_ref,
    };
    const ctx: JobContext = {
      jobId: job.id,
      correlationId: job.correlation_id,
      payload: JSON.parse(job.payload),
      signal: abort.signal,
      attempt: job.attempt,
      maxAttempts: job.max_attempts,
      assertActive: (transaction) => assertOwnership(true, transaction),
      withActiveTransaction: async (work) => {
        abort.signal.throwIfAborted();
        return this.#db.transaction().execute(async (trx) => {
          if (this.#governor) await this.#governor.lockForAdmission(trx);
          await assertOwnership(true, trx);
          const result = await work(trx);
          await assertOwnership(true, trx);
          return result;
        });
      },
      setProgress: async (current, total, unit, phase) => {
        const result = await this.#db
          .updateTable("jobs")
          .set({
            progress_current: current,
            progress_total: total,
            progress_unit: unit ?? null,
            ...(phase !== undefined ? { phase } : {}),
          })
          .where("id", "=", job.id)
          .where("execution_generation", "=", generation)
          .executeTakeFirst();
        // A23: the written values are known — no SELECT * per progress tick.
        if (Number(result.numUpdatedRows) !== 1) return;
        live.progressCurrent = current;
        live.progressTotal = total;
        if (phase !== undefined) live.phase = phase;
        this.changes.emit("change", { ...live });
      },
      setPhase: async (phase) => {
        const result = await this.#db
          .updateTable("jobs")
          .set({ phase })
          .where("id", "=", job.id)
          .where("execution_generation", "=", generation)
          .executeTakeFirst();
        if (Number(result.numUpdatedRows) !== 1) return;
        live.phase = phase;
        this.changes.emit("change", { ...live });
      },
      checkpointResult: async (result) => {
        abort.signal.throwIfAborted();
        await this.#db
          .updateTable("jobs")
          .set({ result: JSON.stringify(result) })
          .where("id", "=", job.id)
          .where("execution_generation", "=", generation)
          .where("status", "=", "running")
          .where("cancel_requested", "=", 0)
          .execute();
      },
      enqueueChild: (type, payload, options = {}) =>
        this.enqueue(type, payload, {
          actorUserId: job.actor_user_id ?? null,
          ...options,
          parentJobId: job.id,
          correlationId: job.correlation_id,
        }),
    };

    try {
      await notification;
      // stop can arrive during the claim's first renewal or initial change notification.
      if (this.#stopped) {
        await this.#returnUnstartedClaim(claimed);
        return;
      }
      await heartbeatTask;
      await ctx.assertActive!();
      // SN098: a handler acts for the person who started the job (or the system), never for
      // whichever request happened to wake the engine.
      const result = await runAsActor(job.actor_user_id ?? null, () => reg.handler(ctx));
      // A normally completed handler can finish during graceful stop. Keep all durable fences,
      // but do not turn that completed work into a failure solely because shutdown requested abort.
      if (!(abort.signal.reason instanceof EngineStoppingError)) abort.signal.throwIfAborted();
      await assertOwnership(false);
      // A10: completion is fenced by generation, lease expiry and the resource-lease row; it does
      // not need the global admission lock. A bounded lock wait that times out is retried (the
      // heartbeat keeps the lease alive meanwhile) instead of failing finished work.
      await withLockTimeoutRetry(4, () =>
        this.#db.transaction().execute(async (trx) => {
          await this.#governor?.boundLockWait?.(trx as unknown as Db);
          await trx
            .updateTable("jobs")
            .set({ execution_generation: generation })
            .where("id", "=", job.id)
            .where("status", "=", "running")
            .where("execution_generation", "=", generation)
            .execute();
          if (leaseId)
            await trx
              .updateTable("resource_leases")
              .set({ id: leaseId })
              .where("id", "=", leaseId)
              .execute();
          const now = nowIso();
          const completion = await trx
            .updateTable("jobs")
            .set({
              status: "succeeded",
              finished_at: now,
              result: JSON.stringify(result ?? null),
              lease_expires_at: null,
            })
            .where("id", "=", job.id)
            .where("status", "=", "running")
            .where("execution_generation", "=", generation)
            .where("cancel_requested", "=", 0)
            .where("lease_expires_at", ">", now)
            .$if(leaseId != null, (query) =>
              query.where(sql<boolean>`exists (
          select 1 from resource_leases where resource_leases.id = ${leaseId}
            and resource_leases.job_id = ${job.id}
            and resource_leases.execution_generation = ${generation}
            and resource_leases.released_at is null and resource_leases.expires_at > ${now}
        )`)
            )
            .executeTakeFirst();
          if (Number(completion.numUpdatedRows) !== 1)
            throw new Error("Job execution lease was lost before completion");
        })
      );
    } catch (err) {
      if (abort.signal.reason instanceof EngineStoppingError)
        await this.#returnUnstartedClaim(claimed);
      else await this.#handleFailure(job, err, abort.signal, generation);
    } finally {
      clearInterval(heartbeat);
      await heartbeatTask;
      // Release THIS execution's resource lease BEFORE removing the job from #running. stop() drains on
      // #running becoming empty, so the delete must be the LAST finalization step — otherwise stop()
      // (or a caller inspecting leases after it) can return while a lease release is still pending,
      // leaving the slot phantom-held until the lease expires (V3-C7 root cause: the CI leak was a
      // succeeded job whose finally had deleted it from #running but not yet released its lease).
      if (this.#governor && leaseId)
        await this.#governor.releaseLease(leaseId).catch(() => undefined);
      await this.#emitChange(job.id).catch(() => undefined);
      releaseSlot();
    }
  }

  async #handleFailure(
    job: JobsTable,
    err: unknown,
    signal: AbortSignal,
    generation: number
  ): Promise<void> {
    const cancelled =
      signal.aborted && signal.reason instanceof CancelledError
        ? true
        : (await this.get(job.id))?.cancel_requested === 1;
    const timeout = !cancelled && (signal.reason instanceof TimeoutError ? signal.reason : err instanceof TimeoutError ? err : null);
    const errorJson = JSON.stringify({
      message: timeout ? timeout.message : err instanceof Error ? err.message : String(err),
      code: cancelled ? "CANCELLED" : timeout ? "TIMEOUT" : "ERROR",
    });

    if (cancelled) {
      await this.#db
        .updateTable("jobs")
        .set({
          status: "cancelled",
          finished_at: nowIso(),
          error: errorJson,
          lease_expires_at: null,
        })
        .where("id", "=", job.id)
        .where("status", "=", "running")
        .where("execution_generation", "=", generation)
        .execute();
      return;
    }

    // A deferral is not a failure: the job goes back to the queue at the requested time WITHOUT
    // consuming its attempt budget (the claim already incremented attempt, so it is handed back).
    if (err instanceof JobDeferredError) {
      await this.#db
        .updateTable("jobs")
        .set({
          status: "queued",
          run_at: err.runAt,
          attempt: Math.max(0, job.attempt - 1),
          error: JSON.stringify({ message: err.message, code: "DEFERRED" }),
          worker_id: null,
          lease_expires_at: null,
          started_at: null,
        })
        .where("id", "=", job.id)
        .where("status", "=", "running")
        .where("execution_generation", "=", generation)
        .execute();
      return;
    }

    // job.attempt already reflects this attempt (incremented at claim time)
    if (job.attempt < job.max_attempts) {
      const backoff = job.backoff_base_ms * 2 ** (job.attempt - 1);
      const jitter = Math.floor(Math.random() * Math.min(1000, backoff));
      await this.#db
        .updateTable("jobs")
        .set({
          status: "queued",
          run_at: new Date(Date.now() + backoff + jitter).toISOString(),
          error: errorJson,
          worker_id: null,
          lease_expires_at: null,
          started_at: null,
        })
        .where("id", "=", job.id)
        .where("status", "=", "running")
        .where("execution_generation", "=", generation)
        .execute();
    } else {
      await this.#db
        .updateTable("jobs")
        .set({ status: "failed", finished_at: nowIso(), error: errorJson, lease_expires_at: null })
        .where("id", "=", job.id)
        .where("status", "=", "running")
        .where("execution_generation", "=", generation)
        .execute();
    }
  }

  async #emitChange(jobId: string): Promise<void> {
    const row = await this.get(jobId);
    if (!row) return;
    const change: JobChange = {
      jobId: row.id,
      type: row.type,
      status: row.status,
      phase: row.phase,
      progressCurrent: row.progress_current,
      progressTotal: row.progress_total,
      correlationId: row.correlation_id,
      resourceRef: row.resource_ref,
    };
    this.changes.emit("change", change);
  }
}

/** PostgreSQL lock_not_available (a bounded lock wait expired). */
function isLockTimeout(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "55P03";
}

/** Run `work`, retrying up to `retries` times (short linear backoff) when a lock wait times out. */
async function withLockTimeoutRetry<T>(retries: number, work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!isLockTimeout(error) || attempt >= retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

export class EngineStoppingError extends Error {
  constructor() {
    super("engine stopping");
  }
}

export class CancelledError extends Error {
  constructor() {
    super("Job cancelled");
    this.name = "CancelledError";
  }
}

export class TimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Job exceeded timeout of ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

/**
 * Thrown by a handler that could not do its work NOW for a reason that is not the job's fault (e.g.
 * its effect is suppressed by the current runtime mode). The engine re-queues the job at `runAt`
 * without consuming an attempt, so suppressed work is neither recorded as succeeded nor exhausted.
 */
export class JobDeferredError extends Error {
  constructor(
    readonly runAt: string,
    reason: string
  ) {
    super(reason);
    this.name = "JobDeferredError";
  }
}

/** Detects a unique-constraint violation across better-sqlite3 (SQLITE_CONSTRAINT_UNIQUE) and pg (23505). */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | undefined;
  if (!e) return false;
  return (
    e.code === "SQLITE_CONSTRAINT_UNIQUE" ||
    e.code === "23505" ||
    /unique constraint/i.test(e.message ?? "")
  );
}
