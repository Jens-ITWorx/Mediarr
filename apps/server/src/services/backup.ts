import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  openSync,
  closeSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import fsp from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { AppConfig } from "@mediarr/config";
import type { Db, DbHandle } from "@mediarr/database";
import {
  createPostgresDb,
  createSqliteDb,
  migrations,
  migrateToLatest,
  sql,
} from "@mediarr/database";
import { MEDIARR_VERSION } from "../routes/system.js";
import { exportArchive, importArchive, manifestFor, type DrArchive } from "./dr.js";
import { backupsToKeep, type BackupPolicy } from "./backupPolicy.js";

const requireFromHere = createRequire(import.meta.url);

/**
 * The snapshot of the connected SQLite file. better-sqlite3 runs VACUUM INTO synchronously, so on
 * the server's own connection the whole process stopped answering for the length of the copy
 * (17.6 s on average on live, health checks included). A worker thread opens its own read-only
 * connection to the very file this connection uses (asked from SQLite itself, never from config)
 * and writes the same VACUUM INTO snapshot; WAL lets it read a consistent state alongside the
 * server's writes. An in-memory or unnamed database keeps the in-process snapshot.
 */
async function sqliteSnapshot(db: Db, target: string): Promise<void> {
  const main = await sql<{
    file: string | null;
  }>`select file from pragma_database_list where name = 'main'`.execute(db);
  const source = main.rows[0]?.file ?? "";
  if (!source || !existsSync(source)) {
    await sql`VACUUM INTO ${sql.lit(target.replace(/\\/g, "/"))}`.execute(db);
    return;
  }
  const driver = requireFromHere.resolve("better-sqlite3");
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(
      `const { workerData } = require("node:worker_threads");
       const Database = require(workerData.driver);
       const source = new Database(workerData.source, { readonly: true, fileMustExist: true });
       try { source.pragma("busy_timeout = 5000"); source.prepare("VACUUM INTO ?").run(workerData.target); }
       finally { source.close(); }`,
      { eval: true, workerData: { driver, source, target } }
    );
    worker.once("error", reject);
    worker.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`SQLite snapshot worker exited with code ${code}`))
    );
  });
}

/**
 * Backup & disaster recovery (OPERATIONS_RESILIENCE §5). SQLite backups use VACUUM INTO —
 * a consistent online snapshot, never a blind copy of a live database. Every backup carries a
 * manifest (app/schema version + sha256) so corruption is DETECTABLE, and the restore drill
 * proves a backup actually opens and migrates in a disposable target before anyone needs it.
 * PostgreSQL deployments use a logical archive from a repeatable-read snapshot.
 */

export interface BackupManifest {
  appVersion: string;
  schemaVersion: string;
  /** Older manifests labelled the running code rather than the archived migration ledger. */
  schemaVersionSource?: "sqlite-snapshot-ledger";
  /** New manifests bind key identity to the archived settings, not the subsequently live DB. */
  keyFingerprintSource?: "sqlite-snapshot-settings";
  createdAt: string;
  dbFile: string;
  sizeBytes: number;
  sha256: string;
  /** New backups bind exact file bytes. Missing on legacy PostgreSQL table-semantic checksums. */
  checksumSource?: "file-bytes";
  /** backup format: "sqlite" = VACUUM INTO .db snapshot; "postgres" = logical .dr.json archive (R19) */
  dialect?: "sqlite" | "postgres";
  /** H-secret: the encryption-key fingerprint this backup's secrets require (never the key itself).
   * A full restore needs the DB backup PLUS the matching key (backed up/escrowed separately). */
  keyFingerprint?: string | null;
  /**
   * Why the backup was taken when it is not part of the operator's retention: "source-sync" is the
   * recovery snapshot a kept-source sync takes before it changes something. Those have their own
   * small retention (`SOURCE_SYNC_BACKUPS_KEPT`) and never count against, or evict, the scheduled
   * daily backups. Absent on every other backup.
   */
  purpose?: "source-sync";
}

/** Recovery snapshots of kept-source syncs that stay; older ones go, separately from the policy. */
export const SOURCE_SYNC_BACKUPS_KEPT = 3;

export interface BackupInfo extends BackupManifest {
  name: string;
}

function schemaVersion(): string {
  return Object.keys(migrations).sort().at(-1)!;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** A manifest is complete or absent: a truncated one made every backup list throw. */
function writeManifest(dir: string, name: string, manifest: BackupManifest): void {
  const target = path.join(dir, `${name}.manifest.json`);
  const staged = `${target}.${randomUUID()}.tmp`;
  let owned = false;
  try {
    const fd = openSync(staged, "wx", 0o600);
    owned = true;
    try {
      writeFileSync(fd, JSON.stringify(manifest, null, 2));
    } finally {
      closeSync(fd);
    }
    renameSync(staged, target);
  } finally {
    if (owned) rmSync(staged, { force: true });
  }
}

async function sqliteSnapshotMetadata(
  filePath: string
): Promise<{ schemaVersion: string; keyFingerprint: string | null }> {
  const { default: SqliteDatabase } = await import("better-sqlite3");
  const snapshot = new SqliteDatabase(filePath, { readonly: true, fileMustExist: true });
  try {
    const row = snapshot
      .prepare(
        `select case when length(cast(name as blob)) between 1 and 256
      then name else null end as name from kysely_migration order by name desc limit 1`
      )
      .get() as { name: string | null } | undefined;
    if (typeof row?.name !== "string" || !row.name || row.name.includes("\0"))
      throw new Error("Backup migration ledger is unavailable");
    const fingerprint = snapshot
      .prepare(
        `select case when length(cast(value as blob)) between 1 and 256
      then value else null end as value from app_settings where key = 'secrets.keyFingerprint'`
      )
      .get() as { value: string | null } | undefined;
    if (
      fingerprint &&
      (typeof fingerprint.value !== "string" ||
        !fingerprint.value ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(fingerprint.value))
    )
      throw new Error("Backup key fingerprint is unavailable or exceeds its safe bound");
    return { schemaVersion: row.name, keyFingerprint: fingerprint?.value ?? null };
  } finally {
    snapshot.close();
  }
}

export function backupsDir(config: Pick<AppConfig, "dataDir">): string {
  return path.join(config.dataDir, "backups");
}

export async function createBackup(
  db: Db,
  config: Pick<AppConfig, "dataDir" | "database">,
  hooks: {
    /** Test seam: runs once the SQLite snapshot is written, before its metadata is read. */
    afterSnapshot?: () => Promise<void>;
    /** Test seam: replaces the SQLite snapshot writer (e.g. one that fails halfway). */
    snapshot?: (db: Db, target: string) => Promise<void>;
    /** Marks a backup that has its own retention (see `BackupManifest.purpose`). */
    purpose?: BackupManifest["purpose"];
  } = {}
): Promise<BackupInfo> {
  // PostgreSQL DR (R19): a portable logical archive (proven by dr.test.ts round-trip on real PG 17),
  // so PG deployments get real, recoverable backups without depending on pg_dump in the container.
  if (config.database.driver === "postgres") {
    return createLogicalBackup(db, config, hooks.purpose);
  }
  const dir = backupsDir(config);
  mkdirSync(dir, { recursive: true });
  const name = `backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  const dbFile = path.join(dir, `${name}.db`);
  // VACUUM INTO writes a consistent snapshot even while the database is in active use (WAL)
  try {
    await (hooks.snapshot ?? sqliteSnapshot)(db, dbFile);
    await hooks.afterSnapshot?.();
    const archived = await sqliteSnapshotMetadata(dbFile);
    const manifest: BackupManifest = {
      appVersion: MEDIARR_VERSION,
      schemaVersion: archived.schemaVersion,
      schemaVersionSource: "sqlite-snapshot-ledger",
      createdAt: new Date().toISOString(),
      dbFile: `${name}.db`,
      sizeBytes: statSync(dbFile).size,
      sha256: await sha256File(dbFile),
      checksumSource: "file-bytes",
      keyFingerprint: archived.keyFingerprint,
      keyFingerprintSource: "sqlite-snapshot-settings",
      ...(hooks.purpose ? { purpose: hooks.purpose } : {}),
    };
    writeManifest(dir, name, manifest);
    return { name, ...manifest };
  } catch (error) {
    // The name is unique to this attempt, so whatever exists there is ours: a VACUUM INTO that
    // failed halfway (a full disk) leaves a partial copy that would otherwise hold the space for a
    // day, which is exactly what keeps the next attempt failing.
    rmSync(dbFile, { force: true });
    throw error;
  }
}

/** PostgreSQL logical backup (R19): export every table to a portable `.dr.json` archive + manifest. */
async function createLogicalBackup(
  db: Db,
  config: Pick<AppConfig, "dataDir" | "database">,
  purpose?: BackupManifest["purpose"]
): Promise<BackupInfo> {
  return createLogicalArchiveBackup(config, await exportArchive(db, "postgres"), purpose);
}

/** Persist an already captured logical snapshot; does not open or restore a database. */
export async function createLogicalArchiveBackup(
  config: Pick<AppConfig, "dataDir">,
  archive: DrArchive,
  purpose?: BackupManifest["purpose"]
): Promise<BackupInfo> {
  if (archive.dialect !== "postgres" || archive.schemaVersion !== schemaVersion())
    throw new Error("Logical backup snapshot does not match the current PostgreSQL archive format");
  const dir = backupsDir(config);
  mkdirSync(dir, { recursive: true });
  const name = `backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  const archiveFile = path.join(dir, `${name}.dr.json`);
  let archiveOwned = false;
  try {
    const keyFingerprint =
      archive.tables["app_settings"]?.find((row) => row["key"] === "secrets.keyFingerprint")?.[
        "value"
      ] ?? null;
    if (
      keyFingerprint !== null &&
      (typeof keyFingerprint !== "string" ||
        !keyFingerprint ||
        keyFingerprint.length > 256 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(keyFingerprint))
    )
      throw new Error("Archived key fingerprint is invalid");
    const file = await fsp.open(archiveFile, "wx", 0o600);
    archiveOwned = true;
    try {
      await file.writeFile(JSON.stringify(archive));
    } finally {
      await file.close();
    }
    const manifest: BackupManifest = {
      appVersion: MEDIARR_VERSION,
      schemaVersion: schemaVersion(),
      createdAt: archive.createdAt,
      dbFile: `${name}.dr.json`,
      sizeBytes: statSync(archiveFile).size,
      sha256: await sha256File(archiveFile),
      checksumSource: "file-bytes",
      dialect: "postgres",
      keyFingerprint,
      ...(purpose ? { purpose } : {}),
    };
    writeManifest(dir, name, manifest);
    return { name, ...manifest };
  } catch (error) {
    if (archiveOwned) await fsp.rm(archiveFile, { force: true });
    throw error;
  }
}

export function listBackups(config: Pick<AppConfig, "dataDir">): BackupInfo[] {
  const dir = backupsDir(config);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".manifest.json"))
    .flatMap((f) => {
      try {
        const manifest = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as BackupManifest;
        if (typeof manifest?.createdAt !== "string") return [];
        return [{ name: f.replace(/\.manifest\.json$/, ""), ...manifest }];
      } catch {
        return []; // unreadable manifest: that backup is not offered; the others stay usable
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface VerifyResult {
  ok: boolean;
  checks: { name: string; ok: boolean; detail?: string }[];
}

/** Corrupt-backup detection: manifest presence, checksum, SQLite integrity_check, schema rows. */
export async function verifyBackup(
  config: Pick<AppConfig, "dataDir">,
  name: string
): Promise<VerifyResult> {
  const dir = backupsDir(config);
  const manifestPath = path.join(dir, `${name}.manifest.json`);
  if (existsSync(manifestPath)) {
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
    if (m.checksumSource !== undefined && m.checksumSource !== "file-bytes")
      return {
        ok: false,
        checks: [{ name: "checksum-source", ok: false, detail: "Unknown backup checksum format" }],
      };
    if (m.dialect === "postgres") {
      if (m.dbFile !== `${name}.dr.json`)
        return {
          ok: false,
          checks: [
            {
              name: "files-present",
              ok: false,
              detail: "Logical backup name does not match manifest",
            },
          ],
        };
      return verifyLogicalBackupFile(path.join(dir, m.dbFile), m);
    }
  }
  const checks: VerifyResult["checks"] = [];
  const dbPath = path.join(dir, `${name}.db`);

  if (!existsSync(manifestPath) || !existsSync(dbPath)) {
    return {
      ok: false,
      checks: [{ name: "files-present", ok: false, detail: "manifest or db file missing" }],
    };
  }
  checks.push({ name: "files-present", ok: true });
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;

  const actualSha = await sha256File(dbPath);
  const shaOk = actualSha === manifest.sha256;
  checks.push({
    name: "checksum",
    ok: shaOk,
    ...(shaOk ? {} : { detail: `sha256 mismatch: backup file was modified or corrupted` }),
  });

  try {
    const { default: SqliteDatabase } = await import("better-sqlite3");
    const raw = new SqliteDatabase(dbPath, { readonly: true });
    try {
      const integrity = raw.pragma("integrity_check") as { integrity_check: string }[];
      const intact = integrity[0]?.integrity_check === "ok";
      checks.push({
        name: "sqlite-integrity",
        ok: intact,
        ...(intact ? {} : { detail: JSON.stringify(integrity).slice(0, 200) }),
      });
      const migrationRows = raw.prepare("select count(*) as n from kysely_migration").get() as {
        n: number;
      };
      checks.push({ name: "schema-present", ok: migrationRows.n > 0 });
    } finally {
      raw.close();
    }
    if (manifest.schemaVersionSource !== undefined || manifest.keyFingerprintSource !== undefined) {
      const archived = await sqliteSnapshotMetadata(dbPath);
      if (manifest.schemaVersionSource !== undefined) {
        const matches =
          manifest.schemaVersionSource === "sqlite-snapshot-ledger" &&
          manifest.schemaVersion === archived.schemaVersion;
        checks.push({
          name: "schema-label",
          ok: matches,
          ...(matches
            ? {}
            : { detail: "manifest schema does not match the archived migration ledger" }),
        });
      }
      if (manifest.keyFingerprintSource !== undefined) {
        const matches =
          manifest.keyFingerprintSource === "sqlite-snapshot-settings" &&
          manifest.keyFingerprint === archived.keyFingerprint;
        checks.push({
          name: "key-fingerprint-label",
          ok: matches,
          ...(matches
            ? {}
            : { detail: "manifest key fingerprint does not match the archived settings" }),
        });
      }
    }
  } catch (err) {
    checks.push({
      name: "sqlite-integrity",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  return { ok: checks.every((c) => c.ok), checks };
}

/** Structural verification of a PostgreSQL logical archive (R19): presence, parse, checksum, schema. */
export const MAX_LEGACY_LOGICAL_VERIFICATION_BYTES = 16 * 1024 * 1024;
/** Local DR preserves its existing full-archive JSON contract. The historical offsite semantic
 * fallback alone is bounded: current raw-file checksums never acquire a new archive-size ceiling.
 * Local logical export/restore still has the original whole-archive JSON memory cost. */
export async function verifyLogicalBackupFile(
  archivePath: string,
  manifest: BackupManifest,
  options: { boundedLegacyOffsite?: boolean } = {}
): Promise<VerifyResult> {
  const fail = (name: string, detail: string): VerifyResult => ({
    ok: false,
    checks: [{ name, ok: false, detail }],
  });
  if (
    manifest.dialect !== "postgres" ||
    !/^backup-[0-9A-Za-z-]{1,200}\.dr\.json$/.test(manifest.dbFile)
  )
    return fail("format", "Not a recognized PostgreSQL logical backup");
  if (manifest.checksumSource !== undefined && manifest.checksumSource !== "file-bytes")
    return fail("checksum-source", "Unknown backup checksum format");
  const boundedLegacy =
    options.boundedLegacyOffsite === true && manifest.checksumSource === undefined;
  let fileSha: string | undefined;
  let archive: DrArchive;
  try {
    const archiveStat = await fsp.stat(archivePath);
    if (boundedLegacy && archiveStat.size > MAX_LEGACY_LOGICAL_VERIFICATION_BYTES)
      return fail(
        "bounded-format",
        "Logical archive exceeds the 16 MiB structural verification limit"
      );
    if (
      !archiveStat.isFile() ||
      (boundedLegacy &&
        (!Number.isSafeInteger(manifest.sizeBytes) || archiveStat.size !== manifest.sizeBytes))
    )
      return fail("size", "Logical archive byte size does not match its manifest");
    if (manifest.checksumSource === "file-bytes") {
      fileSha = await sha256File(archivePath);
      if (fileSha !== manifest.sha256)
        return fail("checksum", "sha256 mismatch: archive was modified or corrupted");
    }
    let parsed: unknown;
    if (!boundedLegacy) {
      // Compatibility with existing large local logical archives; no new size/row cap.
      parsed = JSON.parse(await fsp.readFile(archivePath, "utf8"));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        !("tables" in parsed) ||
        !parsed.tables ||
        typeof parsed.tables !== "object" ||
        Array.isArray(parsed.tables)
      )
        return fail("format", "Logical archive tables are unavailable");
      if (
        !Object.values(parsed.tables).every(
          (rows) =>
            Array.isArray(rows) &&
            rows.every((row) => !!row && typeof row === "object" && !Array.isArray(row))
        )
      )
        return fail("format", "Logical archive rows are unavailable");
    } else {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of createReadStream(archivePath, {
        end: MAX_LEGACY_LOGICAL_VERIFICATION_BYTES,
        highWaterMark: 64 * 1024,
      })) {
        total += (chunk as Buffer).length;
        if (total > MAX_LEGACY_LOGICAL_VERIFICATION_BYTES)
          return fail(
            "bounded-format",
            "Logical archive exceeds the 16 MiB structural verification limit"
          );
        chunks.push(chunk as Buffer);
      }
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      const plain = (value: unknown): value is Record<string, unknown> =>
        !!value && typeof value === "object" && !Array.isArray(value);
      const fields = plain(parsed) ? Object.keys(parsed) : [];
      if (
        !plain(parsed) ||
        fields.length !== 4 ||
        !["schemaVersion", "createdAt", "dialect", "tables"].every((key) => fields.includes(key)) ||
        parsed["dialect"] !== "postgres" ||
        typeof parsed["schemaVersion"] !== "string" ||
        typeof parsed["createdAt"] !== "string" ||
        !Number.isFinite(Date.parse(parsed["createdAt"])) ||
        parsed["createdAt"] !== manifest.createdAt ||
        !plain(parsed["tables"])
      )
        return fail("format", "Logical archive shape or provenance is not recognized");
      const tables = Object.entries(parsed["tables"]);
      let rows = 0;
      if (
        !tables.length ||
        tables.length > 1000 ||
        tables.some(([name, values]) => {
          if (
            !/^[a-z_][a-z0-9_]{0,127}$/i.test(name) ||
            !Array.isArray(values) ||
            (rows += values.length) > 100_000
          )
            return true;
          return values.some(
            (row) =>
              !plain(row) ||
              Object.keys(row).length > 1000 ||
              Object.entries(row).some(
                ([column, value]) =>
                  !/^[a-z_][a-z0-9_]{0,127}$/i.test(column) ||
                  !(
                    value === null ||
                    typeof value === "string" ||
                    typeof value === "boolean" ||
                    (typeof value === "number" && Number.isFinite(value))
                  )
              )
          );
        })
      )
        return fail("format", "Logical archive tables exceed their bounded format");
    }
    archive = parsed as DrArchive;
  } catch {
    return fail("parses", "Logical archive is missing or cannot be parsed safely");
  }
  const shaOk =
    (manifest.checksumSource === "file-bytes" ? fileSha : manifestFor(archive).sha256) ===
    manifest.sha256;
  const schemaOk =
    archive.schemaVersion === schemaVersion() && manifest.schemaVersion === archive.schemaVersion;
  const checks: VerifyResult["checks"] = [
    { name: "files-present", ok: true },
    { name: "parses", ok: true },
    {
      name: "checksum",
      ok: shaOk,
      ...(shaOk ? {} : { detail: "sha256 mismatch: archive was modified or corrupted" }),
    },
    { name: "schema-version", ok: schemaOk },
    { name: "schema-present", ok: Object.keys(archive.tables).length > 0 },
  ];
  return { ok: checks.every((check) => check.ok), checks };
}

export interface RestoreDrillResult {
  ok: boolean;
  detail: string;
  counts: Record<string, number>;
}

/** A drill that stopped this long ago without cleaning up (a restart mid-drill) left its copy behind. */
export const RESTORE_DRILL_SCRATCH_STALE_MS = 6 * 60 * 60 * 1000;

/**
 * Remove database-sized scratch copies a restore drill left in `<dataDir>/.restore-drills` when the
 * process stopped mid-drill (the drill's own `finally` never ran). Only app-owned `restore-*`
 * directories older than `olderThanMs` go; a symlink or a root outside the data directory is left
 * alone. Run at startup (nothing drills yet) and when a drill starts (older than a running drill
 * could be). Returns how many were removed.
 */
export async function cleanupRestoreDrillScratch(
  config: Pick<AppConfig, "dataDir">,
  olderThanMs = RESTORE_DRILL_SCRATCH_STALE_MS
): Promise<number> {
  const scratchRoot = path.join(config.dataDir, ".restore-drills");
  const rootStat = await fsp.lstat(scratchRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return 0;
  const dataReal = await fsp.realpath(config.dataDir);
  if ((await fsp.realpath(scratchRoot)) !== path.join(dataReal, ".restore-drills")) return 0;
  const cutoff = Date.now() - olderThanMs;
  let removed = 0;
  for (const entry of await fsp.readdir(scratchRoot)) {
    if (!/^restore-[\w-]{1,64}$/.test(entry)) continue;
    const scratch = path.join(scratchRoot, entry);
    const stat = await fsp.lstat(scratch).catch(() => null);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.mtimeMs > cutoff) continue;
    await fsp.rm(scratch, { recursive: true, force: true });
    removed++;
  }
  return removed;
}

/** Opens the backup in a DISPOSABLE copy, runs migrations, counts key tables. Proves the
 * backup restores BEFORE a disaster requires it. Never touches the live database. */
export async function restoreDrill(
  config: Pick<AppConfig, "dataDir" | "database">,
  name: string
): Promise<RestoreDrillResult> {
  let manifest: BackupManifest;
  try {
    const manifestPath = path.join(backupsDir(config), `${name}.manifest.json`);
    if ((await fsp.stat(manifestPath)).size > 64 * 1024)
      throw new Error("Manifest exceeds safe bound");
    manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as BackupManifest;
  } catch {
    return {
      ok: false,
      detail: "verification failed - backup manifest is unavailable or invalid",
      counts: {},
    };
  }
  const verify = await verifyBackup(config, name);
  if (!verify.ok) {
    return {
      ok: false,
      detail: "verification failed — refusing to drill a corrupt backup",
      counts: {},
    };
  }
  if (config.database.driver === "postgres") {
    return restoreDrillPostgres(config, name);
  }
  // Database-sized scratch must live on the app's data volume, never container/RAM /tmp.
  const scratchRoot = path.join(config.dataDir, ".restore-drills");
  await fsp.mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const rootStat = await fsp.lstat(scratchRoot);
  const dataReal = await fsp.realpath(config.dataDir);
  if (
    !rootStat.isDirectory() ||
    rootStat.isSymbolicLink() ||
    (await fsp.realpath(scratchRoot)) !== path.join(dataReal, ".restore-drills")
  )
    throw new Error("Restore scratch must be an app-owned data directory");
  await fsp.chmod(scratchRoot, 0o700);
  // A drill interrupted by a restart never reached its cleanup; its copy goes before a new one.
  await cleanupRestoreDrillScratch(config).catch(() => 0);
  const scratch = await fsp.mkdtemp(path.join(scratchRoot, "restore-"));
  const scratchStat = await fsp.lstat(scratch),
    scratchReal = await fsp.realpath(scratch);
  const target = path.join(scratch, "restore.db");
  let handle: DbHandle | undefined;
  try {
    await fsp.copyFile(
      path.join(backupsDir(config), `${name}.db`),
      target,
      constants.COPYFILE_EXCL
    );
    if (typeof manifest.sha256 !== "string" || (await sha256File(target)) !== manifest.sha256)
      throw new Error("Backup changed while preparing the disposable restore");
    handle = createSqliteDb(target);
    const { migrateToLatest } = await import("@mediarr/database");
    await migrateToLatest(handle.db);
    const counts: Record<string, number> = {};
    for (const table of ["users", "movies", "series", "file_assets", "jobs"] as const) {
      const row = await handle.db
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      counts[table] = Number(row.n);
    }
    return { ok: true, detail: "backup restored and migrated in a disposable target", counts };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err), counts: {} };
  } finally {
    try {
      await handle?.destroy();
    } finally {
      const current = await fsp.lstat(scratch).catch(() => null);
      if (current) {
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          current.dev !== scratchStat.dev ||
          current.ino !== scratchStat.ino ||
          (await fsp.realpath(scratch)) !== scratchReal
        )
          throw new Error("Restore scratch identity changed; cleanup refused");
        await fsp.rm(scratch, { recursive: true, force: true });
      }
    }
  }
}

/**
 * PostgreSQL restore-drill (R19): create a DISPOSABLE scratch database on the same server, migrate
 * it, import the logical archive, count key tables, then drop it. Proves the PG backup actually
 * restores before a disaster requires it — never touches the live database. Requires the configured
 * role to be able to CREATE DATABASE (the app's own DB owner typically can; documented otherwise).
 */
async function restoreDrillPostgres(
  config: Pick<AppConfig, "dataDir" | "database">,
  name: string
): Promise<RestoreDrillResult> {
  if (config.database.driver !== "postgres")
    return { ok: false, detail: "not a PostgreSQL deployment", counts: {} };
  const dir = backupsDir(config);
  const manifest = JSON.parse(
    readFileSync(path.join(dir, `${name}.manifest.json`), "utf8")
  ) as BackupManifest;
  const archive = JSON.parse(
    await fsp.readFile(path.join(dir, manifest.dbFile), "utf8")
  ) as DrArchive;

  const url = config.database.url.reveal();
  const scratchName = `mediarr_drill_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = createPostgresDb(url, { max: 1 });
  try {
    await sql.raw(`create database "${scratchName}"`).execute(admin.db);
  } catch (err) {
    await admin.destroy();
    return {
      ok: false,
      detail: `cannot create a disposable drill database (needs CREATEDB): ${err instanceof Error ? err.message : String(err)}`,
      counts: {},
    };
  }
  await admin.destroy();

  const u = new URL(url);
  u.pathname = `/${scratchName}`;
  const handle = createPostgresDb(u.toString(), { max: 2, unboundedStatements: true });
  try {
    await migrateToLatest(handle.db);
    await importArchive(handle.db, "postgres", archive);
    const counts: Record<string, number> = {};
    for (const table of ["users", "movies", "series", "file_assets", "jobs"] as const) {
      const row = await handle.db
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      counts[table] = Number(row.n);
    }
    await handle.destroy();
    return {
      ok: true,
      detail: "PostgreSQL logical archive restored and migrated in a disposable database",
      counts,
    };
  } catch (err) {
    await handle.destroy().catch(() => undefined);
    return { ok: false, detail: err instanceof Error ? err.message : String(err), counts: {} };
  } finally {
    const drop = createPostgresDb(url, { max: 1 });
    await sql
      .raw(`drop database if exists "${scratchName}" with (force)`)
      .execute(drop.db)
      .catch(() => undefined);
    await drop.destroy();
  }
}

/** One persisted restore-drill outcome; error text is never stored (it may name hosts or paths). */
export interface RestoreDrillRecord {
  backupName: string;
  ok: boolean;
  at: string;
  counts: Record<string, number>;
}

export interface Restorability {
  lastAttempt: RestoreDrillRecord | null;
  /** The newest still-present backup whose most recent drill passed; survives a database restore. */
  lastRestorable: RestoreDrillRecord | null;
  newestBackup: string | null;
  /** True only when the newest backup itself has a passing drill. */
  newestBackupProven: boolean;
}

interface RestorabilityFile {
  lastAttempt: RestoreDrillRecord | null;
  /** Latest passing drill per backup; a later failing drill of the same backup removes it. */
  proofs: Record<string, RestoreDrillRecord>;
}

const restorabilityFile = (config: Pick<AppConfig, "dataDir">) =>
  path.join(backupsDir(config), "restorability.json");

function readRecords(config: Pick<AppConfig, "dataDir">): RestorabilityFile {
  try {
    const parsed = JSON.parse(
      readFileSync(restorabilityFile(config), "utf8")
    ) as Partial<RestorabilityFile>;
    return { lastAttempt: parsed.lastAttempt ?? null, proofs: parsed.proofs ?? {} };
  } catch {
    // Absent or unreadable evidence means "not proven", never "restorable".
    return { lastAttempt: null, proofs: {} };
  }
}

/** Records a drill outcome atomically next to the backups it describes. */
export function recordRestoreDrill(
  config: Pick<AppConfig, "dataDir">,
  backupName: string,
  result: RestoreDrillResult,
  now = new Date()
): RestoreDrillRecord {
  const record: RestoreDrillRecord = {
    backupName,
    ok: result.ok,
    at: now.toISOString(),
    counts: result.ok ? result.counts : {},
  };
  const existing = new Set(listBackups(config).map((backup) => backup.name));
  const current = readRecords(config);
  const proofs = Object.fromEntries(
    Object.entries(current.proofs).filter(([name]) => existing.has(name) && name !== backupName)
  );
  if (record.ok) proofs[backupName] = record;
  mkdirSync(backupsDir(config), { recursive: true });
  const temporary = `${restorabilityFile(config)}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify({ lastAttempt: record, proofs }, null, 2), {
    flag: "wx",
  });
  renameSync(temporary, restorabilityFile(config));
  return record;
}

export function readRestorability(config: Pick<AppConfig, "dataDir">): Restorability {
  const { lastAttempt, proofs } = readRecords(config);
  // listBackups is newest first; a proof only counts while its backup still exists.
  const backups = listBackups(config);
  const restorable = backups.find((backup) => proofs[backup.name]?.ok === true);
  return {
    lastAttempt,
    lastRestorable: restorable ? proofs[restorable.name]! : null,
    newestBackup: backups[0]?.name ?? null,
    newestBackupProven: backups.length > 0 && proofs[backups[0]!.name]?.ok === true,
  };
}

/** ST105: a backup older than this is stale enough for the shell's health chip to say so. */
export const BACKUP_STALE_AFTER_MS = 48 * 60 * 60 * 1000;

export interface BackupFreshness {
  newestAt: string | null;
  /** No backup at all, or the newest is older than 48 hours. */
  stale: boolean;
  /** The most recent restore drill failed. */
  drillFailed: boolean;
}

/** ST105: whether the backups need attention, from the newest backup and the last drill. */
export function backupFreshness(
  newestAt: string | null,
  lastAttempt: Pick<RestoreDrillRecord, "ok"> | null,
  now: number = Date.now()
): BackupFreshness {
  const at = newestAt ? Date.parse(newestAt) : Number.NaN;
  return {
    newestAt,
    stale: !Number.isFinite(at) || now - at > BACKUP_STALE_AFTER_MS,
    drillFailed: lastAttempt?.ok === false,
  };
}

/**
 * The snapshot a deploy recorded as its way back (`rollback-point.json`, see rollbackPoint.ts). It is
 * read here directly, not through rollbackPoint.ts, which itself depends on this module.
 */
function rollbackPointBackup(config: Pick<AppConfig, "dataDir">): string | null {
  try {
    const value = JSON.parse(readFileSync(path.join(config.dataDir, "rollback-point.json"), "utf8")) as {
      backupName?: unknown;
    };
    return typeof value.backupName === "string" && /^backup-[\w.-]{1,200}$/.test(value.backupName)
      ? value.backupName
      : null;
  } catch {
    return null;
  }
}

/**
 * The backups retention keeps: the policy over the scheduled and operator backups, the newest
 * `SOURCE_SYNC_BACKUPS_KEPT` kept-source sync snapshots on their own, the newest proven backup and the
 * rollback point's snapshot. `incoming` counts a backup about to be written as the newest one.
 */
function backupsToRetain(
  config: Pick<AppConfig, "dataDir">,
  backups: BackupInfo[],
  policy: BackupPolicy | null,
  incoming = false
): Set<string> {
  const placeholder = { name: "\u0000incoming", createdAt: new Date().toISOString() };
  const regular = backups.filter((backup) => backup.purpose !== "source-sync");
  const keep = backupsToKeep(incoming ? [placeholder, ...regular] : regular, policy);
  keep.delete(placeholder.name);
  for (const backup of backups.filter((item) => item.purpose === "source-sync").slice(0, SOURCE_SYNC_BACKUPS_KEPT))
    keep.add(backup.name);
  // The newest backup a restore drill proved stays until a newer one is proven. Without it a burst
  // of pre-change backups pushed the proof out of the window and the cutover checklist reported no
  // restorable backup until the next weekly drill.
  const { proofs } = readRecords(config);
  const proven = backups.find((backup) => proofs[backup.name]?.ok === true);
  if (proven) keep.add(proven.name);
  // The snapshot a deploy would restore after a failed migration must exist when it is needed.
  const rollback = rollbackPointBackup(config);
  if (rollback) keep.add(rollback);
  return keep;
}

function removeBackups(config: Pick<AppConfig, "dataDir">, backups: BackupInfo[]): number {
  const dir = backupsDir(config);
  for (const backup of backups) {
    // the data file is `${name}.db` (SQLite) or `${name}.dr.json` (PostgreSQL logical archive)
    rmSync(path.join(dir, backup.dbFile), { force: true });
    rmSync(path.join(dir, `${backup.name}.manifest.json`), { force: true });
  }
  return backups.length;
}

/** Data files without a manifest (an interrupted backup) older than `olderThanMs`. */
function removeOrphanBackupFiles(config: Pick<AppConfig, "dataDir">, known: Set<string>, olderThanMs: number): number {
  const dir = backupsDir(config);
  if (!existsSync(dir)) return 0;
  const cutoff = Date.now() - olderThanMs;
  let removed = 0;
  for (const entry of readdirSync(dir)) {
    const orphan = path.join(dir, entry);
    if (!/^backup-.*\.(db|dr\.json)$/.test(entry) || known.has(entry)) continue;
    // Only a file whose own manifest is absent: an unreadable manifest is left for the operator.
    const manifestName = entry.replace(/\.(db|dr\.json)$/, ".manifest.json");
    if (existsSync(path.join(dir, manifestName))) continue;
    try {
      if (statSync(orphan).mtimeMs < cutoff) {
        rmSync(orphan, { force: true });
        removed++;
      }
    } catch {
      // gone meanwhile
    }
  }
  return removed;
}

/**
 * Retention: without a policy keep the newest 14 backups; with one (ST104) keep the newest backup
 * per day for the last N days plus the newest per week for the last M weeks. Delete the rest.
 * Kept-source sync snapshots are kept apart (newest `SOURCE_SYNC_BACKUPS_KEPT`), so a busy sync day
 * never pushes a daily backup out. The newest proven backup and the rollback point's snapshot stay.
 */
export function pruneBackups(
  config: Pick<AppConfig, "dataDir">,
  policy: BackupPolicy | null = null
): number {
  const backups = listBackups(config);
  const keep = backupsToRetain(config, backups, policy);
  const removed = removeBackups(config, backups.filter((item) => !keep.has(item.name)));
  removeOrphanBackupFiles(config, new Set(backups.map((backup) => backup.dbFile)), 24 * 60 * 60 * 1000);
  return removed;
}

/** Prune only kept-source sync snapshots beyond their own small retention (after a sync backup). */
export function pruneSourceSyncBackups(config: Pick<AppConfig, "dataDir">): number {
  const keep = new Set(
    listBackups(config).filter((item) => item.purpose === "source-sync").slice(0, SOURCE_SYNC_BACKUPS_KEPT)
      .map((item) => item.name)
  );
  const rollback = rollbackPointBackup(config);
  if (rollback) keep.add(rollback);
  return removeBackups(
    config,
    listBackups(config).filter((item) => item.purpose === "source-sync" && !keep.has(item.name))
  );
}

export interface BackupSpaceReport {
  freeBytes: number;
  expectedBytes: number;
  /** backups removed (by policy) to make room; 0 when there was room */
  removed: number;
  /** still not enough room after pruning by policy */
  insufficient: boolean;
}

/**
 * Before the daily backup: when the backup volume has less free space than the expected snapshot,
 * prune by the retention policy first, counting the coming backup as the newest one (what the
 * prune after it would remove anyway), plus interrupted copies older than an hour. The newest
 * complete backup is never removed here, whatever the policy, so a failed new snapshot never
 * leaves fewer restorable backups than before. Without this, a full disk stopped every later
 * backup: the prune only ran after a successful snapshot.
 */
export async function ensureBackupSpace(
  config: Pick<AppConfig, "dataDir" | "database">,
  policy: BackupPolicy | null,
  probe: {
    /** Test seam: free bytes on the backups volume. */
    freeBytes?: (dir: string) => Promise<number>;
    /** Test seam: the size a new snapshot is expected to take. */
    expectedBytes?: number;
  } = {}
): Promise<BackupSpaceReport> {
  const dir = backupsDir(config);
  mkdirSync(dir, { recursive: true });
  const free =
    probe.freeBytes ??
    (async (target: string) => {
      const stats = await fsp.statfs(target);
      return Number(stats.bavail) * Number(stats.bsize);
    });
  const backups = listBackups(config);
  let expectedBytes = probe.expectedBytes;
  if (expectedBytes === undefined) {
    expectedBytes = backups[0]?.sizeBytes ?? 0;
    if (config.database.driver === "sqlite") {
      try {
        expectedBytes = Math.max(expectedBytes, statSync(config.database.sqlitePath).size);
      } catch {
        // no file (in-memory): the newest backup's size is the estimate
      }
    }
  }
  // 10% headroom: the snapshot is a fresh copy, and the volume keeps serving other writes meanwhile.
  const needed = Math.ceil(expectedBytes * 1.1);
  const freeBytes = await free(dir);
  if (freeBytes >= needed) return { freeBytes, expectedBytes, removed: 0, insufficient: false };
  const keep = backupsToRetain(config, backups, policy, true);
  if (backups[0]) keep.add(backups[0].name);
  let removed = removeBackups(config, backups.filter((item) => !keep.has(item.name)));
  removed += removeOrphanBackupFiles(config, new Set(backups.map((backup) => backup.dbFile)), 60 * 60 * 1000);
  const after = await free(dir);
  return { freeBytes: after, expectedBytes, removed, insufficient: after < needed };
}
