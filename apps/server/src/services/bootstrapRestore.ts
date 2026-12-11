import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import SqliteDatabase from "better-sqlite3";
import { SecretBox, type AppConfig } from "@mediarr/config";
import { migrations, type Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { z } from "zod";
import { backupsDir, verifyBackup } from "./backup.js";

type Config = Pick<AppConfig, "dataDir" | "database" | "secretKey">;
const nameSchema = z.string().regex(/^backup-[A-Za-z0-9-]{1,200}$/);
const manifestSchema = z.object({
  createdAt: z.string().datetime(),
  sizeBytes: z.number().int().positive(),
  schemaVersion: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  dbFile: z.string(),
  dialect: z.literal("sqlite").optional(),
});
const receiptSchema = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  name: nameSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  schemaVersion: z.string(),
  fingerprint: z.string(),
  databasePath: z.string(),
  activatedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
const previews = new Map<string, { token: string; sha256: string; expires: number }>();
let gate = Promise.resolve();
/** Account creation and staging share this short serialization boundary. */
export async function withBootstrapRestoreGate<T>(run: () => Promise<T>): Promise<T> {
  const previous = gate;
  let release!: () => void;
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await run();
  } finally {
    release();
  }
}
function refused(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}
const stagingPath = (config: Config) =>
  path.join(config.dataDir, ".bootstrap-restore.pending.json");
const attemptPath = (config: Config, id: string) =>
  path.join(config.dataDir, `.bootstrap-restore-${id}`);
async function present(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
async function regular(file: string, directory = false): Promise<void> {
  const stat = await fs.lstat(file);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()))
    refused("Restore inputs must be regular local files in the configured backup directory.");
}
async function sha(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function readJson(file: string): Promise<unknown> {
  await regular(file);
  if ((await fs.stat(file)).size > 32_768) refused("Restore metadata exceeds its size limit.");
  return JSON.parse(await fs.readFile(file, "utf8"));
}
export async function hasPendingBootstrapRestore(config: Config): Promise<boolean> {
  return present(stagingPath(config));
}
export async function assertBootstrapEmpty(db: Db, config: Config): Promise<void> {
  if (await db.selectFrom("users").select("id").executeTakeFirst())
    refused("Restoring before setup requires an installation without accounts.");
  if (await hasPendingBootstrapRestore(config))
    refused("A restore is already staged. Restart to activate it.");
}
function sqliteFacts(
  file: string,
  config: Config
): { schemaVersion: string; accounts: number; fingerprint: string } {
  const raw = new SqliteDatabase(file, { readonly: true, fileMustExist: true });
  try {
    const rows = raw.prepare("select name from kysely_migration order by name").all() as {
      name: string;
    }[];
    const known = Object.keys(migrations).sort();
    if (!rows.length || rows.some((row, index) => known[index] !== row.name))
      refused("The backup requires a different application schema version.");
    const fingerprint = raw
      .prepare("select value from app_settings where key='secrets.keyFingerprint'")
      .get() as { value: string } | undefined;
    if (!fingerprint || fingerprint.value !== SecretBox.fingerprintOf(config.secretKey.reveal()))
      refused(
        "The backup requires its original encryption key. Configure that key before restoring."
      );
    const accounts = raw.prepare("select count(*) as n from users").get() as { n: number };
    return {
      schemaVersion: rows.at(-1)!.name,
      accounts: accounts.n,
      fingerprint: fingerprint.value,
    };
  } finally {
    raw.close();
  }
}
async function inspect(config: Config, name: string) {
  if (config.database.driver !== "sqlite")
    refused(
      "Pre-account restore is currently available for SQLite backups; PostgreSQL restore requires the database recovery procedure."
    );
  nameSchema.parse(name);
  const dir = backupsDir(config);
  await regular(dir, true);
  const manifest = manifestSchema.parse(await readJson(path.join(dir, `${name}.manifest.json`)));
  if (manifest.dbFile !== `${name}.db`) refused("The backup filename does not match its manifest.");
  const file = path.join(dir, manifest.dbFile);
  await regular(file);
  for (const suffix of ["-wal", "-shm", "-journal"])
    if (await present(`${file}${suffix}`))
      refused("The backup has SQLite sidecar files and requires offline recovery review.");
  const before = await fs.stat(file, { bigint: true });
  if (BigInt(manifest.sizeBytes) !== before.size) refused("Backup size changed.");
  if (!(await verifyBackup(config, name)).ok)
    refused("The backup failed checksum or database integrity verification.");
  const facts = sqliteFacts(file, config);
  const after = await fs.stat(file, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    refused("The backup changed during verification.");
  if (facts.schemaVersion !== manifest.schemaVersion)
    refused("The backup schema differs from its manifest.");
  return { file, manifest, facts };
}
export async function listBootstrapBackups(config: Config) {
  if (config.database.driver !== "sqlite")
    return {
      available: false,
      reason: "PostgreSQL pre-account restore requires the database recovery procedure.",
      backups: [],
    };
  const dir = backupsDir(config);
  if (!(await present(dir))) return { available: true, reason: null, backups: [] };
  await regular(dir, true);
  const backups: { name: string; createdAt: string; sizeBytes: number; schemaVersion: string }[] =
    [];
  // Bounded enumeration, including invalid entries: never scan an unbounded backup directory.
  const handle = await fs.opendir(dir);
  let visited = 0;
  try {
    for await (const entry of handle) {
      if (++visited > 500 || backups.length >= 100) break;
      if (!entry.isFile() || !entry.name.endsWith(".manifest.json")) continue;
      const name = entry.name.slice(0, -14);
      if (!nameSchema.safeParse(name).success) continue;
      try {
        const m = manifestSchema.parse(await readJson(path.join(dir, entry.name)));
        if (m.dbFile !== `${name}.db`) continue;
        await regular(path.join(dir, m.dbFile));
        backups.push({
          name,
          createdAt: m.createdAt,
          sizeBytes: m.sizeBytes,
          schemaVersion: m.schemaVersion,
        });
      } catch {
        /* Invalid archives are not offered; preview still verifies selected bytes. */
      }
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  return {
    available: true,
    reason: null,
    backups: backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}
export async function previewBootstrapRestore(config: Config, name: string) {
  const { manifest, facts } = await inspect(config, name);
  const token = randomUUID();
  const expires = Date.now() + 10 * 60_000;
  for (const [key, value] of previews) if (value.expires < Date.now()) previews.delete(key);
  if (previews.size >= 32) previews.delete(previews.keys().next().value!);
  previews.set(`${path.resolve(config.dataDir)}:${name}`, {
    token,
    sha256: manifest.sha256,
    expires,
  });
  return {
    name,
    sha256: manifest.sha256,
    schemaVersion: facts.schemaVersion,
    accounts: facts.accounts,
    keyFingerprintCompatible: true as const,
    confirmationToken: token,
    expiresAt: new Date(expires).toISOString(),
    mediaFilesRestored: false as const,
  };
}
async function durableJson(file: string, value: unknown): Promise<void> {
  const handle = await fs.open(file, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function syncFile(file: string): Promise<void> {
  const handle = await fs.open(file, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function syncDirectory(directory: string): Promise<void> {
  // Windows does not expose directory fsync through Node; file receipts are still flushed.
  if (process.platform === "win32") return;
  const handle = await fs.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
function requireEmptySqlite(file: string): void {
  const raw = new SqliteDatabase(file, { readonly: true, fileMustExist: true });
  try {
    const users = raw.prepare("select count(*) as n from users").get() as { n: number };
    if (users.n !== 0)
      refused("Startup restore refused: accounts now exist in the current installation.");
  } finally {
    raw.close();
  }
}
export async function stageBootstrapRestore(db: Db, config: Config, name: string, token: string) {
  return withBootstrapRestoreGate(async () => {
    if (config.database.driver !== "sqlite")
      refused("Pre-account restore currently requires SQLite.");
    await assertBootstrapEmpty(db, config);
    const key = `${path.resolve(config.dataDir)}:${name}`;
    const preview = previews.get(key);
    if (!preview || preview.expires <= Date.now() || preview.token !== token)
      refused("Preview this backup again before confirming the restore.");
    const { file, manifest, facts } = await inspect(config, name);
    if (manifest.sha256 !== preview.sha256) refused("The backup changed after its preview.");
    await assertBootstrapEmpty(db, config);
    const id = randomUUID();
    const dir = attemptPath(config, id);
    await fs.mkdir(dir, { mode: 0o700 });
    await fs.copyFile(file, path.join(dir, "snapshot.db"), constants.COPYFILE_EXCL);
    await fs.chmod(path.join(dir, "snapshot.db"), 0o600);
    await syncFile(path.join(dir, "snapshot.db"));
    if ((await sha(path.join(dir, "snapshot.db"))) !== manifest.sha256)
      refused("Staged backup checksum changed.");
    // Re-read the actual staged copy, never treat a client token/manifest label as authority.
    sqliteFacts(path.join(dir, "snapshot.db"), config);
    const receipt: Receipt = {
      version: 1,
      id,
      name,
      sha256: manifest.sha256,
      schemaVersion: facts.schemaVersion,
      fingerprint: facts.fingerprint,
      databasePath: path.resolve(config.database.sqlitePath),
    };
    await durableJson(path.join(dir, "pending.json"), receipt);
    await syncDirectory(dir);
    // Atomic no-overwrite publication: interrupted, unpublished attempts never block setup.
    await assertBootstrapEmpty(db, config);
    await fs.link(path.join(dir, "pending.json"), stagingPath(config));
    await syncDirectory(config.dataDir);
    previews.delete(key);
    return {
      staged: true as const,
      restartRequired: true as const,
      mode: "observe" as const,
      mediaFilesRestored: false as const,
    };
  });
}
/** Authenticated bootstrap control: trust the direct socket, never proxy-provided IP headers. */
export function assertBootstrapRestoreTrust(input: {
  token?: string | undefined;
  expectedToken: string | null;
  requireToken: boolean;
  remoteAddress: string | undefined;
}): void {
  if (input.expectedToken) {
    const expected = createHash("sha256").update(input.expectedToken).digest();
    const supplied = createHash("sha256")
      .update(input.token ?? "")
      .digest();
    if (!timingSafeEqual(expected, supplied))
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, "Invalid bootstrap token.", 401);
  } else if (
    input.requireToken ||
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(input.remoteAddress ?? "")
  ) {
    throw new AppError(
      ErrorCode.FORBIDDEN,
      "Configure a bootstrap token or use a direct local setup connection.",
      403
    );
  }
}

/** Call only at startup, before rollback/migration/createDb and before any workers open the DB. */
export async function activateBootstrapRestore(
  config: Config
): Promise<{ restored: boolean; backupName?: string; setAside?: string }> {
  const marker = stagingPath(config);
  if (!(await present(marker))) return { restored: false };
  const receipt = receiptSchema.parse(await readJson(marker));
  if (receipt.fingerprint !== SecretBox.fingerprintOf(config.secretKey.reveal()))
    refused("The staged restore requires its original encryption key before startup activation.");
  const dir = attemptPath(config, receipt.id);
  await regular(dir, true);
  const original = receiptSchema.parse(await readJson(path.join(dir, "pending.json")));
  if (JSON.stringify(original) !== JSON.stringify(receipt))
    refused("Restore publication receipt changed.");
  if (config.database.driver !== "sqlite")
    refused("A staged SQLite restore cannot activate against PostgreSQL.");
  const live = config.database.sqlitePath;
  if (path.resolve(live) !== receipt.databasePath)
    refused("The installation database path changed after restore staging.");
  const ready = `${live}.bootstrap-ready-${receipt.id}`;
  const aside = `${live}.before-bootstrap-${receipt.id}`;
  const activation = path.join(dir, "activation.json");
  const completion = path.join(dir, "completed.json");
  if (await present(completion)) {
    const completed = receiptSchema.parse(await readJson(completion));
    const { activatedSha256, ...binding } = completed;
    if (JSON.stringify(binding) !== JSON.stringify(receipt) || !activatedSha256)
      refused("Restore completion receipt is inconsistent.");
    await regular(live);
    if ((await sha(live)) !== activatedSha256)
      refused(
        "The completed restore database changed before its pending receipt was consumed; recovery review is required."
      );
    await fs.unlink(marker);
    await syncDirectory(config.dataDir);
    return { restored: true, backupName: receipt.name, setAside: aside };
  }
  let prepared: Receipt | undefined;
  if (await present(activation)) prepared = receiptSchema.parse(await readJson(activation));
  if (prepared) {
    const { activatedSha256, ...binding } = prepared;
    if (JSON.stringify(binding) !== JSON.stringify(receipt) || !activatedSha256)
      refused("Restore activation receipt is inconsistent.");
  }
  // A crash after publication but before receipt archival is recovered without replaying the move.
  if (await present(live)) await regular(live);
  const alreadyActivated =
    prepared?.activatedSha256 &&
    (await present(live)) &&
    (await sha(live)) === prepared.activatedSha256;
  if (!alreadyActivated) {
    if (await present(live)) {
      await regular(live);
      requireEmptySqlite(live); // Includes WAL; never count only the main file's older contents.
      if (await present(aside)) {
        await regular(aside);
        const current = await fs.stat(live, { bigint: true });
        const previous = await fs.stat(aside, { bigint: true });
        if (current.dev !== previous.dev || current.ino !== previous.ino)
          refused(
            "Restore recovery found a different existing database beside its preserved aside. Review is required."
          );
      }
    } else {
      if (!(await present(aside)))
        refused("The empty installation database is missing; restore recovery requires review.");
      await regular(aside);
      requireEmptySqlite(aside);
    }
    const snapshot = path.join(dir, "snapshot.db");
    await regular(snapshot);
    if ((await sha(snapshot)) !== receipt.sha256)
      refused("Staged backup checksum changed before startup.");
    const facts = sqliteFacts(snapshot, config);
    if (facts.schemaVersion !== receipt.schemaVersion || facts.fingerprint !== receipt.fingerprint)
      refused("Staged backup identity changed.");
    if (!prepared) {
      await fs.copyFile(snapshot, ready, constants.COPYFILE_EXCL);
      await fs.chmod(ready, 0o600);
      const raw = new SqliteDatabase(ready, { fileMustExist: true });
      try {
        raw.pragma("journal_mode=DELETE");
        raw.transaction(() => {
          const put = raw.prepare(
            "insert into app_settings(key,value,updated_at) values(?,?,?) on conflict(key) do update set value=excluded.value,updated_at=excluded.updated_at"
          );
          const now = new Date().toISOString();
          put.run("runtime.denyAllSideEffects", "1", now);
          put.run("runtime.shadowObserve.since", now, now);
        })();
      } finally {
        raw.close();
      }
      prepared = { ...receipt, activatedSha256: await sha(ready) };
      await syncFile(ready);
      await durableJson(activation, prepared);
      await syncDirectory(dir);
    }
    await regular(ready);
    if ((await sha(ready)) !== prepared.activatedSha256)
      refused("Prepared restore checksum changed.");
    // link+unlink is exclusive even on Windows: rename must not overwrite an unexpected occupant.
    for (const suffix of ["-wal", "-shm", ""]) {
      if (await present(`${live}${suffix}`)) {
        await regular(`${live}${suffix}`);
        if (await present(`${aside}${suffix}`)) {
          await regular(`${aside}${suffix}`);
          const a = await fs.stat(`${live}${suffix}`, { bigint: true });
          const b = await fs.stat(`${aside}${suffix}`, { bigint: true });
          if (a.dev !== b.dev || a.ino !== b.ino)
            refused("A different recovery aside already occupies the restore target.");
        } else await fs.link(`${live}${suffix}`, `${aside}${suffix}`);
        await fs.unlink(`${live}${suffix}`);
      }
    }
    await fs.link(ready, live);
    await syncDirectory(path.dirname(live));
    await fs.unlink(ready);
  }
  // Retain original snapshot + receipts and the empty DB aside; never consume historical backups.
  await durableJson(completion, prepared);
  await syncDirectory(dir);
  await fs.unlink(marker);
  await syncDirectory(config.dataDir);
  return { restored: true, backupName: receipt.name, setAside: aside };
}
