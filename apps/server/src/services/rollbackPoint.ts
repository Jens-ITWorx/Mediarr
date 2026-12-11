import { copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AppConfig } from "@mediarr/config";
import { migrations } from "@mediarr/database";
import { backupsDir, verifyBackup } from "./backup.js";

/**
 * Rollback point (outage 2026-11-13): the deploy controller puts the previous image back when a
 * deploy fails. If the failed build had already migrated the database, that previous image found a
 * schema it did not know, refused to start, and the service stayed down.
 *
 * A build that is about to migrate therefore records which snapshot it took and which migrations
 * were applied at that moment. A build that later finds a newer schema restores exactly that
 * snapshot, but only when every condition below holds; otherwise it refuses as before.
 *
 * Nothing is deleted: the newer database is moved aside next to the live one and stays there.
 * What is lost from the live database is whatever the failed build wrote after it migrated.
 */

export const ROLLBACK_POINT_FILE = "rollback-point.json";
/**
 * A rollback follows a failed deploy within minutes. A later one would drop hours of work the
 * newer build did, so an older point never restores anything: the start is refused as before and
 * the choice is the owner's.
 */
export const ROLLBACK_POINT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

export interface RollbackPoint {
  schema: "mediarr.rollback-point.v1";
  /** The pre-migration snapshot in the backups folder. */
  backupName: string;
  /** Every migration applied when the snapshot was taken, sorted. */
  appliedBefore: string[];
  /** The migrations the recording build was about to apply, sorted. */
  pending: string[];
  createdAt: string;
  /** Revision of the build that recorded the point, when known. */
  recordedBy: string | null;
}

export type RollbackRestoreOutcome =
  | { restored: false; reason: string }
  | {
      restored: true;
      backupName: string;
      /** Where the newer database was moved; it is never deleted. */
      setAside: string;
      /** The migrations the newer database had that this build does not know. */
      unknown: string[];
    };

type RollbackConfig = Pick<AppConfig, "dataDir" | "database">;

function pointPath(config: Pick<AppConfig, "dataDir">): string {
  return path.join(config.dataDir, ROLLBACK_POINT_FILE);
}

export function writeRollbackPoint(
  config: Pick<AppConfig, "dataDir">,
  input: { backupName: string; appliedBefore: string[]; pending: string[]; recordedBy?: string | null }
): RollbackPoint {
  const point: RollbackPoint = {
    schema: "mediarr.rollback-point.v1",
    backupName: input.backupName,
    appliedBefore: [...input.appliedBefore].sort(),
    pending: [...input.pending].sort(),
    createdAt: new Date().toISOString(),
    recordedBy: input.recordedBy ?? null,
  };
  writeFileSync(pointPath(config), JSON.stringify(point, null, 2));
  return point;
}

export function readRollbackPoint(config: Pick<AppConfig, "dataDir">): RollbackPoint | null {
  try {
    const value = JSON.parse(readFileSync(pointPath(config), "utf8")) as Partial<RollbackPoint>;
    const names = (list: unknown): list is string[] =>
      Array.isArray(list) && list.every((name) => typeof name === "string" && /^[\w.-]{1,200}$/.test(name));
    if (
      value.schema !== "mediarr.rollback-point.v1" ||
      typeof value.backupName !== "string" ||
      !/^backup-[\w.-]{1,200}$/.test(value.backupName) ||
      !names(value.appliedBefore) ||
      !names(value.pending) ||
      typeof value.createdAt !== "string" ||
      !Number.isFinite(Date.parse(value.createdAt))
    )
      return null;
    return {
      schema: value.schema,
      backupName: value.backupName,
      appliedBefore: value.appliedBefore,
      pending: value.pending,
      createdAt: value.createdAt,
      recordedBy: typeof value.recordedBy === "string" ? value.recordedBy : null,
    };
  } catch {
    return null;
  }
}

async function ledger(file: string): Promise<string[] | null> {
  const { default: SqliteDatabase } = await import("better-sqlite3");
  let db: InstanceType<typeof SqliteDatabase> | undefined;
  try {
    db = new SqliteDatabase(file, { readonly: true, fileMustExist: true });
    const rows = db.prepare("select name from kysely_migration order by name").all() as { name: string }[];
    return rows.map((row) => row.name);
  } catch {
    return null; // no database yet, or no ledger: nothing to compare
  } finally {
    db?.close();
  }
}

const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/**
 * Runs before the database is opened. Restores the recorded pre-migration snapshot when, and only
 * when, this build meets a schema it does not know and the rollback point proves the way back.
 */
export async function restoreRollbackPointIfNeeded(
  config: RollbackConfig,
  options: { enabled: boolean; now?: () => number }
): Promise<RollbackRestoreOutcome> {
  if (config.database.driver !== "sqlite") return { restored: false, reason: "not a SQLite database" };
  const dbPath = config.database.sqlitePath;
  if (!existsSync(dbPath)) return { restored: false, reason: "no database yet" };

  const known = new Set(Object.keys(migrations));
  const applied = await ledger(dbPath);
  if (!applied) return { restored: false, reason: "no migration ledger" };
  const unknown = applied.filter((name) => !known.has(name));
  if (unknown.length === 0) return { restored: false, reason: "schema is known to this build" };

  if (!options.enabled) return { restored: false, reason: "automatic rollback restore is switched off" };
  const point = readRollbackPoint(config);
  if (!point) return { restored: false, reason: "no rollback point was recorded" };
  const age = (options.now?.() ?? Date.now()) - Date.parse(point.createdAt);
  if (age < 0 || age > ROLLBACK_POINT_MAX_AGE_MS) return { restored: false, reason: "the rollback point is too old" };
  // The snapshot must be a schema this build fully knows, and the live database must be exactly
  // that schema plus what the recording build applied: no third build in between.
  if (!point.appliedBefore.every((name) => known.has(name)))
    return { restored: false, reason: "the rollback point is not a schema this build knows" };
  if (!sameSet(applied, [...point.appliedBefore, ...point.pending]))
    return { restored: false, reason: "the database changed again after the rollback point" };
  if (!unknown.every((name) => point.pending.includes(name)))
    return { restored: false, reason: "the unknown migrations do not come from the recorded upgrade" };

  const verify = await verifyBackup(config, point.backupName);
  if (!verify.ok) return { restored: false, reason: "the pre-migration snapshot did not pass verification" };
  const snapshot = path.join(backupsDir(config), `${point.backupName}.db`);
  const snapshotLedger = await ledger(snapshot);
  if (!snapshotLedger || !sameSet(snapshotLedger, point.appliedBefore))
    return { restored: false, reason: "the pre-migration snapshot does not hold the recorded schema" };

  const stamp = new Date(options.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, "-");
  const setAside = `${dbPath}.newer-schema-${stamp}`;
  // Bring the snapshot next to the database first, so a failure here leaves the live file untouched.
  const staged = `${dbPath}.rollback-staged-${stamp}`;
  copyFileSync(snapshot, staged);
  if (statSync(staged).size !== statSync(snapshot).size) return { restored: false, reason: "the snapshot copy is incomplete" };
  renameSync(dbPath, setAside);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, setAside + suffix);
  }
  renameSync(staged, dbPath);
  // The point is used up: a second start must never restore again.
  renameSync(pointPath(config), path.join(config.dataDir, `rollback-point.restored-${stamp}.json`));
  return { restored: true, backupName: point.backupName, setAside, unknown };
}
