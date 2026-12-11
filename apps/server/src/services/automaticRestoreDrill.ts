import type { AppConfig } from "@mediarr/config";
import type { JobContext } from "@mediarr/jobs";
import {
  listBackups, readRestorability, recordRestoreDrill, restoreDrill,
  type RestoreDrillRecord, type RestoreDrillResult,
} from "./backup.js";

export const AUTOMATIC_RESTORE_DRILL_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const AUTOMATIC_RESTORE_DRILL_FAILURE_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * The existing daily backup job bounds retry frequency; unreadable/future evidence is never proof.
 * A passing drill only waits out the interval while a backup it proved still exists: once retention
 * removed that backup nothing is restorable, so the next backup is drilled at once.
 */
export function automaticRestoreDrillDue(
  last: Pick<RestoreDrillRecord, "at" | "ok"> | null, now: number, proofPresent = true
): boolean {
  if (last?.ok === true && !proofPresent) return true;
  const at = last && typeof last.at === "string" ? Date.parse(last.at) : NaN;
  if (!last || !Number.isFinite(now) || !Number.isFinite(at) || at > now || typeof last.ok !== "boolean") return true;
  return now - at >= (last.ok ? AUTOMATIC_RESTORE_DRILL_INTERVAL_MS : AUTOMATIC_RESTORE_DRILL_FAILURE_RETRY_MS);
}

interface Dependencies {
  lastAttempt: () => RestoreDrillRecord | null;
  /** Whether a backup that a drill proved restorable still exists. */
  proven: () => boolean;
  drill: () => Promise<RestoreDrillResult>;
  present: () => boolean;
  record: (result: RestoreDrillResult, at: Date) => RestoreDrillRecord;
  now: () => Date;
}
export type AutomaticRestoreDrillOutcome = { attempted: false; lastAttempt: RestoreDrillRecord | null } | { attempted: true; record: RestoreDrillRecord };

/** Runs inside backup.create's shared concurrency=1, never restores the live DB or starts a scheduler. */
export async function automaticRestoreDrill(
  config: Pick<AppConfig, "dataDir" | "database">,
  backupName: string,
  ctx: Pick<JobContext, "signal" | "assertActive" | "withActiveTransaction">,
  overrides: Partial<Dependencies> = {}
): Promise<AutomaticRestoreDrillOutcome> {
  const deps: Dependencies = {
    lastAttempt: () => readRestorability(config).lastAttempt,
    proven: () => readRestorability(config).lastRestorable !== null,
    drill: () => restoreDrill(config, backupName),
    present: () => listBackups(config).some(backup => backup.name === backupName),
    record: (result, at) => recordRestoreDrill(config, backupName, result, at),
    now: () => new Date(),
    ...overrides,
  };
  const lastAttempt = deps.lastAttempt();
  if (!automaticRestoreDrillDue(lastAttempt, deps.now().getTime(), deps.proven())) return { attempted: false, lastAttempt };
  const assertActive = ctx.assertActive, withActiveTransaction = ctx.withActiveTransaction;
  if (!assertActive || !withActiveTransaction) throw new Error("Automatic restore drill requires the current job execution fence");
  ctx.signal.throwIfAborted();
  await assertActive();
  let result: RestoreDrillResult;
  try {
    result = await deps.drill();
    // A successful restore must include real table-count evidence, including empty tables.
    const counted = ["users", "movies", "series", "file_assets", "jobs"].every(table =>
      Number.isSafeInteger(result.counts?.[table]) && result.counts[table]! >= 0);
    if (!result.ok || !counted) result = { ok: false, detail: "Disposable restore verification failed", counts: {} };
  } catch {
    // Database drivers and corrupt archives can include paths/hosts; never publish their raw error.
    result = { ok: false, detail: "Disposable restore verification failed", counts: {} };
  }
  // A worker cancelled/replaced during the long restore must never publish a late positive proof.
  ctx.signal.throwIfAborted();
  await assertActive();
  const record = await withActiveTransaction(async () => {
    ctx.signal.throwIfAborted();
    const currentResult = deps.present() ? result : { ok: false, detail: "Backup is no longer present", counts: {} };
    // Synchronous atomic rename occurs while JobEngine holds its job/generation/resource locks.
    return deps.record(currentResult, deps.now());
  });
  return { attempted: true, record };
}
