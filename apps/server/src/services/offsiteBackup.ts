import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import {
  type BigIntStats,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import fsp, { open } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type { AppConfig, OffsiteBackupConfig } from "@mediarr/config";
import { SafeHttpClient } from "@mediarr/networking";
import { backupsDir, verifyLogicalBackupFile, type BackupManifest } from "./backup.js";
import { S3Client } from "./s3Client.js";

/**
 * Encrypted offsite backup (Backup/DR). A local backup (.db or .dr.json plus manifest) is
 * encrypted client-side with AES-256-GCM under a key derived (scrypt) from an operator passphrase
 * supplied by the deployment or sealed interface settings, then uploaded to an S3-compatible bucket. The
 * provider never sees plaintext or the key. Verification downloads, decrypts and re-hashes; a
 * fetched backup becomes an ordinary local backup that the existing restore drill/restore use.
 *
 * Object format `MDROFF01` | u32 header length | header JSON | ciphertext | 16-byte GCM tag. The
 * header (KDF salt, IV, backup manifest) is authenticated as additional data.
 */
const MAGIC = Buffer.from("MDROFF01", "ascii");
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 64 * 1024;
export const OFFSITE_SUFFIX = ".mbak";
const DEFAULT_PART_BYTES = 16 * 1024 * 1024;
const MIN_PART_BYTES = 5 * 1024 * 1024;
const MAX_PART_BYTES = 64 * 1024 * 1024;
const KDF = { name: "scrypt", N: 32768, r: 8, p: 1 } as const;
const BACKUP_NAME = /^backup-[0-9A-Za-z-]{1,200}$/;

interface OffsiteHeader {
  version: 1;
  kdf: typeof KDF & { salt: string };
  iv: string;
  name: string;
  manifest: BackupManifest;
}

export class OffsiteBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OffsiteBackupError";
  }
}

function deriveKey(passphrase: string, salt: Buffer, kdf: { N: number; r: number; p: number }) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      passphrase,
      salt,
      32,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 128 * kdf.N * kdf.r * 2 },
      (error, key) => (error ? reject(error) : resolve(key))
    )
  );
}

function readManifest(dataDir: string, name: string): BackupManifest {
  if (!BACKUP_NAME.test(name)) throw new OffsiteBackupError("Invalid backup name");
  const file = path.join(backupsDir({ dataDir }), `${name}.manifest.json`);
  if (!existsSync(file)) throw new OffsiteBackupError("Backup not found");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as BackupManifest;
  if (manifest.dbFile !== `${name}.db` && manifest.dbFile !== `${name}.dr.json`)
    throw new OffsiteBackupError("Backup manifest does not match its name");
  return manifest;
}

/** One S3 client per operation, under the deployment's explicit private-host allowance. */
export function createOffsiteS3(
  config: Pick<AppConfig, "allowPrivateHosts"> & { offsiteBackup: OffsiteBackupConfig }
): S3Client {
  const http = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts,
    // The S3 client retries itself so each attempt is freshly signed.
    retries: 0,
    timeoutMs: 15 * 60_000,
    maxResponseBytes: 8 * 1024 * 1024,
    userAgent: "Mediarr offsite backup",
  });
  return new S3Client(http, config.offsiteBackup);
}

/** The non-secret target description an operator may see. */
export function offsiteTarget(config: OffsiteBackupConfig) {
  return {
    endpoint: config.endpoint,
    bucket: config.bucket,
    prefix: config.prefix,
    region: config.region,
  };
}

/**
 * Uploads a just-created backup when an offsite target is configured, recording the outcome.
 * Never throws: an unreachable bucket must not turn a good local backup into a failed job.
 */
export async function uploadAfterBackup(
  config: Pick<AppConfig, "dataDir" | "allowPrivateHosts" | "offsiteBackup">,
  name: string
): Promise<{ ok: true; key: string; sizeBytes: number } | { ok: false; error: string } | null> {
  if (!config.offsiteBackup) return null;
  const offsite = { ...config, offsiteBackup: config.offsiteBackup };
  try {
    const result = await uploadOffsiteBackup(createOffsiteS3(offsite), offsite, name);
    recordOffsiteStatus(config, {
      lastUpload: { ...result, at: new Date().toISOString(), ok: true },
    });
    return { ok: true, key: result.key, sizeBytes: result.sizeBytes };
  } catch (error) {
    const text = offsiteErrorText(error);
    recordOffsiteStatus(config, {
      lastUpload: { name, at: new Date().toISOString(), ok: false, error: text },
    });
    return { ok: false, error: text };
  }
}

export function offsiteKey(config: Pick<OffsiteBackupConfig, "prefix">, name: string): string {
  return `${config.prefix}${name}${OFFSITE_SUFFIX}`;
}

/** Streams header + ciphertext + tag as chunks; plaintext is never held in memory whole. */
async function* encryptedChunks(
  file: string,
  name: string,
  manifest: BackupManifest,
  passphrase: string
): AsyncGenerator<Buffer> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, KDF);
  const header: OffsiteHeader = {
    version: 1,
    kdf: { ...KDF, salt: salt.toString("base64") },
    iv: iv.toString("base64"),
    name,
    manifest,
  };
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(headerBytes.length);
  const prefix = Buffer.concat([MAGIC, length, headerBytes]);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(prefix);
  yield prefix;
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 }))
    yield cipher.update(chunk as Buffer);
  yield Buffer.concat([cipher.final(), cipher.getAuthTag()]);
}

export interface OffsiteUploadResult {
  name: string;
  key: string;
  sizeBytes: number;
  sha256: string;
  parts: number;
}

/** Encrypts one local backup and uploads it; a multipart upload is aborted on any failure. */
export async function uploadOffsiteBackup(
  s3: S3Client,
  config: Pick<AppConfig, "dataDir"> & { offsiteBackup: OffsiteBackupConfig },
  name: string,
  options: { partBytes?: number } = {}
): Promise<OffsiteUploadResult> {
  const manifest = readManifest(config.dataDir, name);
  const file = path.join(backupsDir(config), manifest.dbFile);
  const requestedPartBytes = options.partBytes ?? DEFAULT_PART_BYTES;
  if (
    !Number.isSafeInteger(requestedPartBytes) ||
    requestedPartBytes <= 0 ||
    requestedPartBytes > MAX_PART_BYTES
  )
    throw new OffsiteBackupError(
      "Multipart size must be a positive whole byte count at most 64 MiB"
    );
  const partBytes = Math.max(requestedPartBytes, MIN_PART_BYTES);
  const key = offsiteKey(config.offsiteBackup, name);
  const digest = createHash("sha256");
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let total = 0;
  let uploadId: string | null = null;
  const parts: { partNumber: number; etag: string }[] = [];
  const flush = async (final: boolean) => {
    const body = Buffer.concat(pending);
    pending = [];
    pendingBytes = 0;
    if (final && uploadId === null) {
      await s3.putObject(key, body);
      return;
    }
    uploadId ??= await s3.createMultipartUpload(key);
    parts.push({
      partNumber: parts.length + 1,
      etag: await s3.uploadPart(key, uploadId, parts.length + 1, body),
    });
  };
  try {
    for await (const chunk of encryptedChunks(
      file,
      name,
      manifest,
      config.offsiteBackup.passphrase.reveal()
    )) {
      digest.update(chunk);
      total += chunk.length;
      pending.push(chunk);
      pendingBytes += chunk.length;
      // Keep one extra byte back so the final part is never empty.
      while (pendingBytes > partBytes) {
        const joined = Buffer.concat(pending);
        pending = [joined.subarray(0, partBytes)];
        pendingBytes = partBytes;
        const rest = joined.subarray(partBytes);
        await flush(false);
        pending = [rest];
        pendingBytes = rest.length;
      }
    }
    await flush(true);
    if (uploadId !== null) await s3.completeMultipartUpload(key, uploadId, parts);
  } catch (error) {
    if (uploadId !== null) await s3.abortMultipartUpload(key, uploadId).catch(() => undefined);
    throw error;
  }
  return {
    name,
    key,
    sizeBytes: total,
    sha256: digest.digest("hex"),
    parts: Math.max(parts.length, 1),
  };
}

/** Decrypts an offsite object file into `destination`, returning its authenticated header. */
export async function decryptOffsiteFile(
  source: string,
  destination: string,
  passphrase: string
): Promise<{ header: OffsiteHeader; sha256: string }> {
  const size = statSync(source).size;
  const handle = await open(source, "r");
  let header: OffsiteHeader;
  let prefixLength: number;
  let tag: Buffer;
  try {
    const fixed = Buffer.alloc(MAGIC.length + 4);
    await handle.read(fixed, 0, fixed.length, 0);
    if (!fixed.subarray(0, MAGIC.length).equals(MAGIC))
      throw new OffsiteBackupError("Not a Mediarr offsite backup");
    const headerLength = fixed.readUInt32BE(MAGIC.length);
    prefixLength = fixed.length + headerLength;
    if (headerLength > MAX_HEADER_BYTES || prefixLength + TAG_BYTES > size)
      throw new OffsiteBackupError("Offsite backup header is malformed");
    const headerBytes = Buffer.alloc(headerLength);
    await handle.read(headerBytes, 0, headerLength, fixed.length);
    header = JSON.parse(headerBytes.toString("utf8")) as OffsiteHeader;
    if (
      header.version !== 1 ||
      header.kdf?.name !== "scrypt" ||
      ![16384, 32768, 65536, 131072].includes(header.kdf.N) ||
      header.kdf.r !== 8 ||
      header.kdf.p !== 1 ||
      typeof header.iv !== "string" ||
      typeof header.name !== "string" ||
      !BACKUP_NAME.test(header.name)
    )
      throw new OffsiteBackupError("Offsite backup header is unsupported");
    tag = Buffer.alloc(TAG_BYTES);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  const prefix = Buffer.alloc(prefixLength);
  const prefixHandle = await open(source, "r");
  try {
    await prefixHandle.read(prefix, 0, prefixLength, 0);
  } finally {
    await prefixHandle.close();
  }
  const key = await deriveKey(passphrase, Buffer.from(header.kdf.salt, "base64"), header.kdf);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"));
  decipher.setAAD(prefix);
  decipher.setAuthTag(tag);
  const digest = createHash("sha256");
  const hashing = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      digest.update(chunk);
      done(null, chunk);
    },
  });
  // Unauthenticated plaintext is streamed to a caller-owned scratch file, which is removed on any
  // failure and only promoted after the GCM tag and the manifest checksum have both verified.
  if (existsSync(destination)) throw new OffsiteBackupError("Decryption target already exists");
  try {
    await pipeline(
      createReadStream(source, { start: prefixLength, end: size - TAG_BYTES - 1 }),
      decipher,
      hashing,
      createWriteStream(destination, { flags: "wx", mode: 0o600 })
    );
  } catch (error) {
    rmSync(destination, { force: true });
    if (error instanceof Error && /unable to authenticate data/i.test(error.message))
      throw new OffsiteBackupError(
        "Offsite backup could not be decrypted: wrong passphrase or the object was altered"
      );
    const code = (error as NodeJS.ErrnoException).code;
    throw new OffsiteBackupError(
      `Offsite backup could not be written while decrypting${code ? ` (${code})` : ""}`
    );
  }
  return { header, sha256: digest.digest("hex") };
}

/**
 * A private scratch folder under the backups directory. Folders left by an interrupted earlier
 * verify/fetch (crash or kill) are removed first, so unauthenticated plaintext never lingers.
 */
function scratchDir(config: Pick<AppConfig, "dataDir">, purpose: "verify" | "fetch"): string {
  const dir = backupsDir(config);
  mkdirSync(dir, { recursive: true });
  const staleBefore = Date.now() - 6 * 60 * 60_000;
  for (const entry of readdirSync(dir)) {
    if (!/^\.offsite-(verify|fetch)-[0-9a-f]{16}$/.test(entry)) continue;
    const full = path.join(dir, entry);
    try {
      if (statSync(full).mtimeMs < staleBefore) rmSync(full, { recursive: true, force: true });
    } catch {
      // Another operation may own or have just removed it.
    }
  }
  const scratch = path.join(dir, `.offsite-${purpose}-${randomBytes(8).toString("hex")}`);
  mkdirSync(scratch, { mode: 0o700 });
  return scratch;
}

async function downloadAndDecrypt(
  s3: S3Client,
  config: { offsiteBackup: OffsiteBackupConfig },
  key: string,
  scratch: string
) {
  if (!key.startsWith(config.offsiteBackup.prefix) || !key.endsWith(OFFSITE_SUFFIX))
    throw new OffsiteBackupError("Object is outside the configured offsite prefix");
  const encrypted = path.join(scratch, "object.mbak");
  const plain = path.join(scratch, "plain");
  await s3.getObjectToFile(key, encrypted);
  const result = await decryptOffsiteFile(
    encrypted,
    plain,
    config.offsiteBackup.passphrase.reveal()
  );
  const manifest = result.header.manifest;
  if (manifest.checksumSource !== undefined && manifest.checksumSource !== "file-bytes")
    throw new OffsiteBackupError("Unknown backup checksum format");
  if (manifest.dialect === "postgres" && manifest.checksumSource === undefined) {
    if (!(await verifyLogicalBackupFile(plain, manifest, { boundedLegacyOffsite: true })).ok)
      throw new OffsiteBackupError(
        "Legacy logical backup did not pass bounded structural and semantic verification"
      );
  } else if (result.sha256 !== manifest.sha256)
    throw new OffsiteBackupError("Decrypted backup does not match its manifest checksum");
  if (offsiteKey(config.offsiteBackup, result.header.name) !== key)
    throw new OffsiteBackupError("Offsite object name does not match its authenticated header");
  return { plain, ...result };
}

export interface OffsiteVerifyResult {
  key: string;
  name: string;
  sha256: string;
  sizeBytes: number;
  verifiedAt: string;
}

/** Proves an offsite object downloads, authenticates under the passphrase and matches its manifest. */
export async function verifyOffsiteBackup(
  s3: S3Client,
  config: Pick<AppConfig, "dataDir"> & { offsiteBackup: OffsiteBackupConfig },
  key: string
): Promise<OffsiteVerifyResult> {
  // The decrypted database never leaves the data directory (not a shared or RAM-backed /tmp).
  const scratch = scratchDir(config, "verify");
  try {
    const result = await downloadAndDecrypt(s3, config, key, scratch);
    return {
      key,
      name: result.header.name,
      sha256: result.sha256,
      sizeBytes: result.header.manifest.sizeBytes,
      verifiedAt: new Date().toISOString(),
    };
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

/** Restores an offsite object as a local backup (never replacing one); restore stays separate. */
export async function fetchOffsiteBackup(
  s3: S3Client,
  config: Pick<AppConfig, "dataDir"> & { offsiteBackup: OffsiteBackupConfig },
  key: string
): Promise<{ name: string; manifest: BackupManifest }> {
  const dir = backupsDir(config);
  const scratch = scratchDir(config, "fetch");
  try {
    const {
      plain,
      header,
      sha256: verifiedFileSha,
    } = await downloadAndDecrypt(s3, config, key, scratch);
    const { name, manifest } = header;
    if (manifest.dbFile !== `${name}.db` && manifest.dbFile !== `${name}.dr.json`)
      throw new OffsiteBackupError("Offsite backup manifest does not match its name");
    const dataFile = path.join(dir, manifest.dbFile);
    const manifestFile = path.join(dir, `${name}.manifest.json`);
    if (existsSync(dataFile) || existsSync(manifestFile))
      throw new OffsiteBackupError("A local backup with this name already exists");
    let owned: BigIntStats | undefined;
    try {
      // Exclusive creation pins the exact new inode. A racing existing backup is never replaced.
      const output = await fsp.open(dataFile, "wx", 0o600);
      const copiedHash = createHash("sha256");
      try {
        owned = await output.stat({ bigint: true });
        for await (const chunk of createReadStream(plain, { highWaterMark: 1024 * 1024 })) {
          const bytes = chunk as Buffer;
          copiedHash.update(bytes);
          let offset = 0;
          while (offset < bytes.length) {
            const written = await output.write(bytes, offset, bytes.length - offset);
            if (!written.bytesWritten)
              throw new OffsiteBackupError("Backup promotion stopped before completion");
            offset += written.bytesWritten;
          }
        }
        await output.sync();
      } finally {
        await output.close();
      }
      if (copiedHash.digest("hex") !== verifiedFileSha)
        throw new OffsiteBackupError("Decrypted backup changed during promotion");
      const current = await fsp.lstat(dataFile, { bigint: true });
      if (!owned || !current.isFile() || current.dev !== owned.dev || current.ino !== owned.ino)
        throw new OffsiteBackupError("Backup promotion target changed");
      const stagedManifest = path.join(scratch, "manifest.json");
      await fsp.writeFile(stagedManifest, JSON.stringify(manifest, null, 2), {
        flag: "wx",
        mode: 0o600,
      });
      // Linking a fully written small manifest is atomic and fails if another receipt appeared.
      await fsp.link(stagedManifest, manifestFile);
      return { name, manifest };
    } catch (error) {
      if (owned && !existsSync(manifestFile)) {
        const current = await fsp.lstat(dataFile, { bigint: true }).catch(() => null);
        if (current?.isFile() && current.dev === owned.dev && current.ino === owned.ino)
          await fsp.unlink(dataFile);
      }
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new OffsiteBackupError("A local backup with this name already exists");
      throw error;
    }
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

export async function listOffsiteBackups(
  s3: S3Client,
  config: { offsiteBackup: OffsiteBackupConfig }
) {
  const objects = await s3.listObjects(config.offsiteBackup.prefix);
  return objects
    .filter((object) => object.key.endsWith(OFFSITE_SUFFIX))
    .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
}

/** Last upload/verification outcome, kept next to the local backups (no secrets). */
export interface OffsiteStatus {
  lastUpload: (Partial<OffsiteUploadResult> & { at: string; ok: boolean; error?: string }) | null;
  lastVerify: (Partial<OffsiteVerifyResult> & { at: string; ok: boolean; error?: string }) | null;
}

const statusFile = (dataDir: string) => path.join(backupsDir({ dataDir }), "offsite.json");

export function readOffsiteStatus(config: Pick<AppConfig, "dataDir">): OffsiteStatus {
  try {
    const value = JSON.parse(readFileSync(statusFile(config.dataDir), "utf8")) as OffsiteStatus;
    return { lastUpload: value.lastUpload ?? null, lastVerify: value.lastVerify ?? null };
  } catch {
    return { lastUpload: null, lastVerify: null };
  }
}

export function recordOffsiteStatus(
  config: Pick<AppConfig, "dataDir">,
  change: Partial<OffsiteStatus>
): OffsiteStatus {
  const next = { ...readOffsiteStatus(config), ...change };
  mkdirSync(backupsDir(config), { recursive: true });
  const temporary = `${statusFile(config.dataDir)}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, JSON.stringify(next, null, 2));
  renameSync(temporary, statusFile(config.dataDir));
  return next;
}

/** Error text safe to persist and show: S3/crypto messages carry no credentials or keys. */
export function offsiteErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "offsite backup failed";
  return message.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
}
