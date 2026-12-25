import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "@mediarr/config";
import type { Db, DbHandle } from "@mediarr/database";
import { createPostgresDb, migrations, migrateToLatest, sql } from "@mediarr/database";
import { backupsDir, createBackup, pruneBackups } from "./backup.js";
import { readBackupPolicy } from "./backupPolicy.js";
import {
  ROLLBACK_POINT_MAX_AGE_MS,
  readRollbackPoint,
  writeRollbackPoint,
} from "./rollbackPoint.js";

/**
 * Migration-safe startup (UNRAID_DEPLOYMENT "Upgrade safety"): Docker/Unraid is the updater,
 * Mediarr's job on boot is to refuse the dangerous cases and back up before the irreversible
 * one. Never scans or moves media because the app upgraded — schema only.
 */

export interface UpgradeReport {
  appliedBefore: number;
  pending: string[];
  backupName: string | null;
  refused: string | null;
}

async function appliedMigrationNames(handle: DbHandle): Promise<string[]> {
  try {
    const rows = await sql<{ name: string }>`select name from kysely_migration`.execute(handle.db);
    return rows.rows.map((r) => r.name);
  } catch {
    return []; // fresh database — table not created yet
  }
}

/** Serializes only the short filesystem claim/release, never the backup or migration itself.
 * The existing migration-lock row supplies a crash-released SQL write lock on both dialects.
 * This prevents two stale-lock recoverers from unlinking each other's freshly acquired claim.
 */
async function withMigrationLockGuard<T>(handle: DbHandle, action: () => T): Promise<T> {
  return handle.db.transaction().execute(async (trx) => {
    await sql`update kysely_migration_lock set is_locked = is_locked where id = 'migration_lock'`.execute(
      trx
    );
    return action();
  });
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((name, i) => name === right[i]);
}

/**
 * The snapshot recorded for exactly this schema and pending set, when it is recent and its file
 * still exists. Recent means within the rollback window: a crash loop retries within minutes,
 * while an attempt days later (after running the old image meanwhile) needs a fresh snapshot.
 */
function reusablePreMigrationBackup(
  config: Pick<AppConfig, "dataDir">,
  applied: readonly string[],
  pending: readonly string[],
  now: number = Date.now()
): string | null {
  const point = readRollbackPoint(config);
  if (!point || !sameNames(point.appliedBefore, applied) || !sameNames(point.pending, pending))
    return null;
  const age = now - Date.parse(point.createdAt);
  if (age < 0 || age > ROLLBACK_POINT_MAX_AGE_MS) return null;
  return existsSync(path.join(backupsDir(config), `${point.backupName}.db`))
    ? point.backupName
    : null;
}

function ownsLock(lockPath: string, token: string): boolean {
  try {
    return readFileSync(lockPath, "utf8") === token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Run schema work on a connection without the normal pool's statement timeout. On PostgreSQL the
 * request pool bounds every statement at 30 s, which a migration that rewrites or indexes a large
 * table can exceed; it then rolled back and every restart hit the same timeout. A dedicated
 * single-connection pool without that bound is opened for the work and closed after it. SQLite
 * has no statement timeout, so the normal handle is used.
 */
export async function withMigrationConnection<T>(
  handle: DbHandle,
  config: Pick<AppConfig, "database">,
  work: (db: Db) => Promise<T>
): Promise<T> {
  if (handle.driver !== "postgres" || config.database.driver !== "postgres") return work(handle.db);
  const migration = createPostgresDb(config.database.url.reveal(), { max: 1, unboundedStatements: true });
  try {
    return await work(migration.db);
  } finally {
    await migration.destroy();
  }
}

export async function prepareDatabase(
  handle: DbHandle,
  config: Pick<AppConfig, "dataDir" | "database">,
  options: { revision?: string | null } = {}
): Promise<UpgradeReport> {
  const known = new Set(Object.keys(migrations));
  let applied = await appliedMigrationNames(handle);

  // Downgrade / foreign-schema guard: the database knows migrations this build does not.
  const assertKnownSchema = (names: string[]): void => {
    const unknown = names.filter((name) => !known.has(name));
    if (unknown.length === 0) return;
    throw new Error(
      `refusing to start: database schema is NEWER than this Mediarr build (unknown migrations: ${unknown.join(
        ", "
      )}). Upgrade the container image, or restore the matching backup from /config/backups. ` +
        `No usable rollback point applied, so nothing was restored automatically.`
    );
  };
  assertKnownSchema(applied);

  let pending = Object.keys(migrations)
    .sort()
    .filter((name) => !applied.includes(name));

  let backupName: string | null = null;
  if (pending.length > 0 && applied.length > 0) {
    // A no-op or fresh start needs no legacy file lock: a crashed upgrade must not block
    // an already-current image or a restored previous schema that has nothing to migrate.
    const lockPath = path.join(config.dataDir, "migration.lock");
    const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
    await withMigrationLockGuard(handle, () => {
      if (existsSync(lockPath)) {
        const at = Number(readFileSync(lockPath, "utf8").split(" ")[1]);
        // Unknown/future timestamps are not proof that a migration died.
        if (!Number.isFinite(at) || at <= 0 || Date.now() - at < 10 * 60 * 1000) {
          throw new Error(
            `refusing to start: another Mediarr process appears to be migrating this database (${lockPath}). ` +
              `If that process crashed, verify it has stopped before removing its lock.`
          );
        }
        rmSync(lockPath);
      }
      writeFileSync(lockPath, token, { flag: "wx" });
    });
    try {
      // The first read preceded acquiring the claim: another starter may have finished in between.
      applied = await appliedMigrationNames(handle);
      assertKnownSchema(applied);
      pending = Object.keys(migrations)
        .sort()
        .filter((name) => !applied.includes(name));
      if (pending.length === 0) {
        return { appliedBefore: applied.length, pending, backupName: null, refused: null };
      }
      // existing install about to change schema irreversibly → automatic pre-backup (SQLite)
      if (config.database.driver === "sqlite") {
        // A failed migration rolls back as a whole, so a restart retries the same pending set on the
        // same schema. Reuse the snapshot taken for that attempt instead of adding a full backup on
        // every restart of a crash loop until the disk is full.
        const previous = reusablePreMigrationBackup(config, applied, pending);
        if (previous) {
          backupName = previous;
        } else {
          const backup = await createBackup(handle.db, config);
          backupName = backup.name;
          if (!ownsLock(lockPath, token)) {
            throw new Error("Migration lock ownership changed before recording its rollback point");
          }
          // The way back for the previous image if this deploy is rolled back after migrating.
          writeRollbackPoint(config, {
            backupName,
            appliedBefore: applied,
            pending,
            recordedBy: options.revision ?? null,
          });
        }
      }
      if (!ownsLock(lockPath, token))
        throw new Error("Migration lock ownership changed before migration");
      await withMigrationConnection(handle, config, migrateToLatest);
    } finally {
      await withMigrationLockGuard(handle, () => {
        if (ownsLock(lockPath, token)) rmSync(lockPath);
      });
    }
    // AU-B2 (owner decision 2026-11-11): a pre-migration snapshot follows the same retention as the
    // daily backup, so deploys no longer pile up snapshots that nothing ever removes. Best effort: a
    // retention problem never blocks the start; the newest snapshot (this one) is always kept.
    if (backupName) {
      try {
        pruneBackups(config, await readBackupPolicy(handle.db));
      } catch {
        /* retention retries after the next daily backup */
      }
    }
  } else {
    await withMigrationConnection(handle, config, migrateToLatest); // fresh install or no-op
  }

  return { appliedBefore: applied.length, pending, backupName, refused: null };
}
