import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";

/**
 * Audit A2 — completed-grab import reconciler.
 *
 * `import.grab` used to be enqueued ONLY on the poll that flipped a grab to `completed`, AFTER the
 * poller had already committed that status. A crash/throw between the commit and the enqueue, an
 * import.grab recorded as a "succeeded" suppression, or an import job that exhausted its attempts
 * left the grab `completed` forever: never imported, and (completed being an ACTIVE grab state)
 * blocking a re-grab of the release.
 *
 * Each `downloads.poll` therefore re-derives the missing work from durable state: a grab that is
 * `completed` with no queued/running import.grab and no import.grab that genuinely succeeded gets one
 * (idempotency key `import:<grabId>`, the same key the transition path uses, so the two never
 * double-enqueue). Bounded per run, and bounded per grab: after `maxFailedImports` failed import
 * jobs, or within `failedCooldownMs` of the last failure, it is left for an operator. An import the
 * operator cancelled is never re-enqueued.
 */
export interface ImportReconcileOptions {
  /** max grabs re-enqueued per run */
  limit?: number;
  /** failed import.grab jobs after which a grab is no longer retried automatically */
  maxFailedImports?: number;
  /** minimum time since the last failed import.grab before retrying */
  failedCooldownMs?: number;
  /** only grabs completed within this window (older ones may have had their jobs pruned) */
  windowDays?: number;
}

export interface ImportReconcileResult {
  enqueued: string[];
  failed: { grabId: string; error: string }[];
}

export async function reconcileCompletedGrabImports(
  db: Db,
  enqueue: (grabId: string, correlationId: string) => Promise<unknown>,
  options: ImportReconcileOptions = {}
): Promise<ImportReconcileResult> {
  const limit = Math.max(1, options.limit ?? 25);
  const maxFailed = Math.max(1, options.maxFailedImports ?? 3);
  const cooldownCut = new Date(
    Date.now() - (options.failedCooldownMs ?? 15 * 60_000)
  ).toISOString();
  const windowCut = new Date(Date.now() - (options.windowDays ?? 14) * 86_400_000).toISOString();
  // An import job for this grab: the canonical key, or any import.grab whose payload names the grab
  // (operator/recovery enqueues use other keys). `suppressed`/`skipped` results are legacy
  // "succeeded" suppressions: they did no import.
  const importJobs = (alias: string, projection = "1") => {
    const a = sql.raw(alias);
    return sql`select ${sql.raw(projection)} from jobs ${a} where ${a}.type = 'import.grab' and (${a}.idempotency_key = ${sql.lit("import:")} || grabs.id or ${a}.payload like ${sql.lit("%")} || grabs.id || ${sql.lit("%")})`;
  };
  const candidates = await db
    .selectFrom("grabs")
    .select(["id", "correlation_id"])
    .where("status", "=", "completed")
    .where("completed_at", "is not", null)
    .where("completed_at", ">=", windowCut)
    .where(
      sql<boolean>`not exists (${importJobs("j")} and (j.status in ('queued', 'running') or (j.status = 'succeeded' and (j.result is null or (j.result not like '%"suppressed":true%' and j.result not like '{"skipped":%')))))`
    )
    // An operator cancel (POST /jobs/:id/cancel → JobEngine.requestCancel, the only path that sets
    // cancel_requested) is the "do not import this" lever: terminal for the grab, never reconciled.
    .where(
      sql<boolean>`not exists (${importJobs("x")} and x.status = 'cancelled' and x.cancel_requested = 1)`
    )
    // Any other stopped import (failed, or cancelled without an operator request) counts toward the
    // retry budget and the cooldown, so nothing re-enqueues without bound.
    .where(
      sql<boolean>`not exists (${importJobs("f")} and f.status in ('failed', 'cancelled') and f.finished_at >= ${cooldownCut})`
    )
    .where(
      sql<boolean>`(${importJobs("c", "count(*)")} and c.status in ('failed', 'cancelled')) < ${maxFailed}`
    )
    .orderBy("completed_at")
    .orderBy("id")
    .limit(limit)
    .execute();
  const result: ImportReconcileResult = { enqueued: [], failed: [] };
  for (const grab of candidates) {
    try {
      await enqueue(grab.id, grab.correlation_id);
      result.enqueued.push(grab.id);
    } catch (error) {
      result.failed.push({
        grabId: grab.id,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
    }
  }
  return result;
}
