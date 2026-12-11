import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "@mediarr/config";
import type { DbHandle } from "@mediarr/database";
import { migrations, migrateToLatest, sql } from "@mediarr/database";
import { createBackup, pruneBackups } from "./backup.js";
import { readBackupPolicy } from "./backupPolicy.js";
import { writeRollbackPoint } from "./rollbackPoint.js";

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

function ownsLock(lockPath: string, token: string): boolean {
  try {
    return readFileSync(lockPath, "utf8") === token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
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
      if (!ownsLock(lockPath, token))
        throw new Error("Migration lock ownership changed before migration");
      await migrateToLatest(handle.db);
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
    await migrateToLatest(handle.db); // fresh install or no-op
  }

  return { appliedBefore: applied.length, pending, backupName, refused: null };
}
