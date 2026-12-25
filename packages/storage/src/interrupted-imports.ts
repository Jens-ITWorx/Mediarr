import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { IMPORT_EXECUTION_LEASE_MS } from "./executor.js";
import { lstatSourceIdentity } from "./fsops.js";

export interface InterruptedImportSweepReport {
  /** plans left `executing` by a dead owner, now `failed` or `needs_review` */
  plansRetired: number;
  /** unreleased space-reservation rows freed */
  reservationsReleased: number;
  /** recorded partials removed by exact (dev, ino) */
  partialsRemoved: number;
  /** recorded partials left alone: placed, already gone, or no longer the recorded object */
  partialsLeft: number;
  /** candidates skipped because an execution took them over while the sweep ran */
  live: number;
}

const SWEEP_LEASE_MS = IMPORT_EXECUTION_LEASE_MS;
/** P1-1 — a lease-less legacy plan must be this far past its last update before it is swept. */
const LEGACY_STALE_MS = 6 * 60 * 60 * 1000;
const LEASE_MIGRATION = "0135_import_execution_leases";
const IMPORT_STEP_KINDS = new Set(["mkdir", "hardlink", "reflink", "copy", "verify", "place", "unlink"]);

/** The error prefix of a plan whose execution stopped before it finished; executing it again resumes. */
export const INTERRUPTED_EXECUTION = "INTERRUPTED_EXECUTION:";

/**
 * A plan its own job stopped (a deploy, a cancel, a timeout) is interrupted, not failed: it is
 * recorded exactly as the sweep records a dead owner's plan, so the next import attempt resumes it.
 */
export async function markImportInterrupted(db: Db, planId: string, reason: string): Promise<void> {
  const progressed = await db
    .selectFrom("file_operations")
    .select("id")
    .where("plan_id", "=", planId)
    .where("state", "in", ["in_progress", "done", "needs_review"])
    .limit(1)
    .executeTakeFirst();
  await db
    .updateTable("import_plans")
    .set({
      status: progressed ? "needs_review" : "failed",
      updated_at: nowIso(),
      error: `${INTERRUPTED_EXECUTION} ${reason}; execute the plan again to resume, or review it.`,
    })
    .where("id", "=", planId)
    .where("status", "in", ["executing", "failed"])
    .execute();
}

/** When the lease migration was applied: lease-less plans updated after it are never legacy. */
async function leaseMigrationAppliedAt(db: Db): Promise<number | null> {
  try {
    const result = await sql<{ timestamp: string }>`select timestamp from kysely_migration where name = ${LEASE_MIGRATION}`.execute(db);
    const value = Date.parse(String(result.rows[0]?.timestamp ?? ""));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** True only for a plan row the ImportExecutor itself materialized (deletion, music dedup and
 * orphan remediation also use import_plans and its `executing` status, without leases). */
async function isImportExecutorPlan(db: Db, planId: string, planJson: string): Promise<boolean> {
  let plan: unknown;
  try {
    plan = JSON.parse(planJson);
  } catch {
    return false;
  }
  const value = plan as {
    files?: unknown;
    volumeReservations?: unknown;
    collisions?: unknown;
    preserveSource?: unknown;
  };
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray(value.files) ||
    !Array.isArray(value.volumeReservations) ||
    !Array.isArray(value.collisions) ||
    typeof value.preserveSource !== "boolean" ||
    !value.files.every(
      (file: { sourceQuickHash?: unknown; strategy?: unknown }) =>
        typeof file?.sourceQuickHash === "string" && typeof file.strategy === "string"
    )
  )
    return false;
  const kinds = await db
    .selectFrom("file_operations")
    .select("kind")
    .where("plan_id", "=", planId)
    .execute();
  return kinds.length > 0 && kinds.every((row) => IMPORT_STEP_KINDS.has(row.kind));
}

/**
 * S4 — retire import executions a crash or kill interrupted. `ImportExecutor.execute()` releases
 * its reservations in `finally` and copy failures remove their own partial, but a process that
 * dies mid-execution leaves the plan `executing`, its `space_reservations` booked forever and a
 * `.mediarr-partial` on disk. A plan qualifies only when its execution lease expired (or never
 * existed — journals from before leases). The sweep takes the lease over first, so an executor
 * that resumes the plan meanwhile wins and the sweep backs off.
 *
 * Partial removal is a filesystem effect: it runs only under a FILESYSTEM_WRITE capability and
 * only for a partial whose CURRENT identity equals the (dev, ino) the journal recorded at creation.
 * The plan stays resumable (`failed`/`needs_review` plans can be executed again).
 */
export async function sweepInterruptedImports(
  db: Db,
  options: {
    authorizeWrite?: () => Promise<EffectCapability | null>;
    now?: () => Date;
    limit?: number;
    signal?: AbortSignal;
  } = {}
): Promise<InterruptedImportSweepReport> {
  const now = options.now ?? (() => new Date());
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
  const report: InterruptedImportSweepReport = {
    plansRetired: 0,
    reservationsReleased: 0,
    partialsRemoved: 0,
    partialsLeft: 0,
    live: 0,
  };
  // P1-1 — only plans an ImportExecutor owned: every such execution writes a lease row before
  // its preflight and deletes it when it finishes, so a remaining row with an expired lease is an
  // interrupted execution. Lease-less rows (deletion, music dedup, orphan remediation, or a plan
  // between executions) are never swept, except journals interrupted BEFORE leases existed.
  const nowMs = now().getTime();
  const leased = await db
    .selectFrom("import_plan_executions")
    .select("plan_id")
    .where("lease_expires_at", "<=", now().toISOString())
    .orderBy("lease_expires_at", "asc")
    .limit(limit)
    .execute();
  const candidates = new Set(leased.map((row) => row.plan_id));
  const migratedAt = await leaseMigrationAppliedAt(db);
  const legacy = new Set<string>();
  if (migratedAt !== null) {
    const cutoff = new Date(Math.min(migratedAt, nowMs - LEGACY_STALE_MS)).toISOString();
    const stale = await db
      .selectFrom("import_plans")
      .select(["id", "plan"])
      .where("status", "=", "executing")
      .where("updated_at", "<", cutoff)
      .where("id", "not in", db.selectFrom("import_plan_executions").select("plan_id"))
      .orderBy("updated_at", "asc")
      .limit(limit)
      .execute();
    const staleReserved = await db
      .selectFrom("space_reservations as reservation")
      .innerJoin("import_plans as plan", "plan.id", "reservation.plan_id")
      .select(["plan.id", "plan.plan"])
      .where("reservation.released_at", "is", null)
      .where("reservation.created_at", "<", cutoff)
      .where("plan.updated_at", "<", cutoff)
      .where("plan.id", "not in", db.selectFrom("import_plan_executions").select("plan_id"))
      .groupBy(["plan.id", "plan.plan"])
      .limit(limit)
      .execute();
    for (const row of [...stale, ...staleReserved])
      if (!candidates.has(row.id) && (await isImportExecutorPlan(db, row.id, row.plan)))
        legacy.add(row.id);
  }

  for (const planId of [...candidates, ...legacy]) {
    options.signal?.throwIfAborted();
    const token = `sweep:${randomUUID()}`;
    let takenOver = false;
    try {
      takenOver = await db.transaction().execute(async (trx) => {
        const lease = await trx
          .selectFrom("import_plan_executions")
          .select(["owner", "lease_expires_at"])
          .where("plan_id", "=", planId)
          .executeTakeFirst();
        if (lease && Date.parse(lease.lease_expires_at) > now().getTime()) return false;
        if (!lease && !legacy.has(planId)) return false; // finished meanwhile
        const expires = new Date(now().getTime() + SWEEP_LEASE_MS).toISOString();
        // P3-1 — a concurrent executor/sweeper wins quietly: count rows, never raise a conflict.
        if (lease) {
          const updated = await trx
            .updateTable("import_plan_executions")
            .set({ owner: token, started_at: nowIso(), lease_expires_at: expires })
            .where("plan_id", "=", planId)
            .where("owner", "=", lease.owner)
            .where("lease_expires_at", "=", lease.lease_expires_at)
            .executeTakeFirst();
          return Number(updated.numUpdatedRows) === 1;
        }
        const inserted = await trx
          .insertInto("import_plan_executions")
          .values({ plan_id: planId, owner: token, started_at: nowIso(), lease_expires_at: expires })
          .onConflict((oc) => oc.column("plan_id").doNothing())
          .executeTakeFirst();
        return Number(inserted.numInsertedOrUpdatedRows ?? 0n) === 1;
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      takenOver = false;
    }
    if (!takenOver) {
      report.live++;
      continue;
    }
    const stillOurs = async (reader: Db = db) =>
      (
        await reader
          .selectFrom("import_plan_executions")
          .select("owner")
          .where("plan_id", "=", planId)
          .executeTakeFirst()
      )?.owner === token;

    const removedCopies: number[] = [];
    try {
      const capability = options.authorizeWrite ? await options.authorizeWrite() : null;
      if (capability) {
        assertCapability(capability, "FILESYSTEM_WRITE", "import.sweep-interrupted");
        const partials = await db
          .selectFrom("import_partial_artifacts")
          .select(["id", "step_index", "path", "device_id", "inode"])
          .where("plan_id", "=", planId)
          .where("removed_at", "is", null)
          .execute();
        for (const partial of partials) {
          options.signal?.throwIfAborted();
          const matches = async () => {
            const current = await lstatSourceIdentity(partial.path).catch(() => null);
            return (
              current?.type === "file" &&
              current.deviceId === partial.device_id &&
              current.inode === partial.inode
            );
          };
          // P3-2 — lease first, then the exact identity, then the unlink with nothing in between.
          if (
            !path.basename(partial.path).endsWith(".mediarr-partial") ||
            !(await matches()) ||
            !(await stillOurs()) ||
            !(await matches())
          ) {
            report.partialsLeft++;
            continue;
          }
          await fsp.unlink(partial.path);
          await db
            .updateTable("import_partial_artifacts")
            .set({ removed_at: nowIso() })
            .where("id", "=", partial.id)
            .execute();
          removedCopies.push(partial.step_index);
          report.partialsRemoved++;
        }
      }

      await db.transaction().execute(async (trx) => {
        if (!(await stillOurs(trx))) return;
        const plan = await trx
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", planId)
          .executeTakeFirst();
        // A removed partial invalidates its copy + partial-verify steps unless the placement already
        // happened (a crash between link and unlink leaves the partial NAME on the placed object):
        // reset them so resuming the plan copies again instead of finding nothing to place.
        for (const copyIndex of removedCopies) {
          const placed = await trx
            .selectFrom("file_operations")
            .select("id")
            .where("plan_id", "=", planId)
            .where("step_index", "=", copyIndex + 2)
            .where("kind", "=", "place")
            .where("state", "=", "done")
            .executeTakeFirst();
          if (placed) continue;
          await trx
            .updateTable("file_operations")
            .set({ state: "pending" })
            .where("plan_id", "=", planId)
            .where("step_index", "in", [copyIndex, copyIndex + 1])
            .where("kind", "in", ["copy", "verify"])
            .execute();
        }
        if (plan?.status === "executing") {
          const progressed = await trx
            .selectFrom("file_operations")
            .select("id")
            .where("plan_id", "=", planId)
            .where("state", "in", ["in_progress", "done", "needs_review"])
            .limit(1)
            .executeTakeFirst();
          await trx
            .updateTable("import_plans")
            .set({
              status: progressed ? "needs_review" : "failed",
              updated_at: nowIso(),
              error:
                `${INTERRUPTED_EXECUTION} the executing process stopped before the plan finished; its reservations were released. Execute the plan again to resume, or review it.`,
            })
            .where("id", "=", planId)
            .where("status", "=", "executing")
            .execute();
          report.plansRetired++;
        }
        const released = await trx
          .updateTable("space_reservations")
          .set({ released_at: nowIso() })
          .where("plan_id", "=", planId)
          .where("released_at", "is", null)
          .executeTakeFirst();
        report.reservationsReleased += Number(released.numUpdatedRows);
        await trx
          .deleteFrom("import_plan_executions")
          .where("plan_id", "=", planId)
          .where("owner", "=", token)
          .execute();
      });
    } catch (error) {
      // Leave the takeover lease to expire; the next sweep retries this plan.
      if (options.signal?.aborted) throw error;
    }
  }
  return report;
}
