import type { Db } from "@mediarr/database";
import { nowIso, runAsActor } from "@mediarr/database";
import type { JobEngine } from "./engine.js";

export interface IntervalSchedule {
  kind: "interval";
  everyMs: number;
  /**
   * Per-run job timeout (A9). Omitted or `null`: no timeout. Only schedules whose handler honours
   * `ctx.signal` opt in (usually via `defaultScheduledTimeoutMs`): a handler that ignores the
   * signal would finish its work, then be recorded as timed out and retried.
   */
  timeoutMs?: number | null;
}

/** Bounds for the opt-in scheduled-job timeout (A9). */
export const SCHEDULED_TIMEOUT_MIN_MS = 30 * 60_000;
export const SCHEDULED_TIMEOUT_MAX_MS = 6 * 60 * 60_000;

/** The opt-in default for a signal-honouring schedule: its interval clamped to [30 min, 6 h]. */
export function defaultScheduledTimeoutMs(everyMs: number): number {
  return Math.min(SCHEDULED_TIMEOUT_MAX_MS, Math.max(SCHEDULED_TIMEOUT_MIN_MS, everyMs));
}

/** The timeout a scheduled run of `spec` is enqueued with; `undefined` means none. */
export function scheduledTimeoutMs(spec: ScheduleSpec): number | undefined {
  return spec.timeoutMs ?? undefined;
}

export type ScheduleSpec = IntervalSchedule;

/**
 * Durable scheduler: schedule definitions live in `job_schedules`; the scheduler only ENQUEUES
 * jobs (never runs domain work). Overlap prevention is structural — the enqueue uses the
 * schedule name as idempotency key, so while a previous run is still queued/running no duplicate
 * is created (no in-memory "running" boolean anywhere).
 */
export class Scheduler {
  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  #activeTick: Promise<unknown> = Promise.resolve();
  #generation = 0;

  constructor(
    private readonly db: Db,
    private readonly engine: JobEngine,
    private readonly pollMs = 1_000
  ) {}

  /** Idempotent upsert; `next_run_at` of a new schedule is now + interval (no boot storm). */
  async define(
    name: string,
    jobType: string,
    spec: ScheduleSpec,
    payload: unknown = null,
    options: { enabled?: boolean; runImmediately?: boolean } = {}
  ): Promise<void> {
    const now = nowIso();
    const nextRun = options.runImmediately
      ? now
      : new Date(Date.now() + spec.everyMs).toISOString();
    const existing = await this.db
      .selectFrom("job_schedules")
      .select(["name"])
      .where("name", "=", name)
      .executeTakeFirst();
    if (existing) {
      await this.db
        .updateTable("job_schedules")
        .set({
          job_type: jobType,
          schedule: JSON.stringify(spec),
          payload: JSON.stringify(payload),
          enabled: options.enabled === false ? 0 : 1,
          updated_at: now,
        })
        .where("name", "=", name)
        .execute();
    } else {
      await this.db
        .insertInto("job_schedules")
        .values({
          name,
          job_type: jobType,
          schedule: JSON.stringify(spec),
          payload: JSON.stringify(payload),
          enabled: options.enabled === false ? 0 : 1,
          next_run_at: nextRun,
          last_enqueued_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
  }

  async tick(shouldContinue: () => boolean = () => true): Promise<void> {
    const now = nowIso();
    const due = await this.db
      .selectFrom("job_schedules")
      .selectAll()
      .where("enabled", "=", 1)
      .where("next_run_at", "<=", now)
      .execute();

    for (const schedule of due) {
      if (!shouldContinue()) break;
      const spec = JSON.parse(schedule.schedule) as ScheduleSpec;
      // advance next_run_at FIRST (guarded), so a crash between advance and enqueue skips one
      // run instead of double-running — schedules are periodic, missing one beat is safe.
      const advanced = await this.db
        .updateTable("job_schedules")
        .set({
          next_run_at: new Date(Date.now() + spec.everyMs).toISOString(),
          last_enqueued_at: now,
          updated_at: now,
        })
        .where("name", "=", schedule.name)
        .where("next_run_at", "=", schedule.next_run_at)
        .executeTakeFirst();
      if (Number(advanced.numUpdatedRows) !== 1) continue;

      // One refused/failed enqueue (e.g. an effect denied at admission by the runtime mode) must not
      // abort the tick for every later due schedule; it is recorded by the admission guard.
      try {
        const timeoutMs = scheduledTimeoutMs(spec);
        await this.engine.enqueue(schedule.job_type, JSON.parse(schedule.payload), {
          idempotencyKey: `schedule:${schedule.name}`,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
      } catch {
        /* this beat is skipped; the next interval retries */
      }
    }
  }

  async start(): Promise<void> {
    if (!this.#stopped) return;
    this.#stopped = false;
    const generation = ++this.#generation;
    const active = () => !this.#stopped && this.#generation === generation;
    // SN098 defence in depth: schedules are system work, even when start() is reached from a
    // signed-in request, so every tick (and what it enqueues) runs without an actor.
    const loop = async (): Promise<void> => {
      if (!active()) return;
      this.#activeTick = runAsActor(null, () => this.tick(active)).catch(() => undefined);
      await this.#activeTick;
      if (active()) this.#timer = setTimeout(() => void runAsActor(null, loop), this.pollMs);
    };
    await runAsActor(null, loop);
  }

  /** Drain the already-started database work before callers close its connection pool. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#generation++;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#activeTick;
  }
}
