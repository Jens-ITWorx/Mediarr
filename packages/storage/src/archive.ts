import fsp from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { freeBytes } from "./fsops.js";

export interface ExtractionResult {
  extractedFiles: string[];
  skipped: { entry: string; reason: string }[];
}

export interface ExtractionOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
  /** required free space headroom after extraction */
  minFreeBytes?: number;
}

export class ArchiveSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveSafetyError";
  }
}

/** Never traverse a pre-existing link while constructing the private extraction tree. */
async function ensureDirectories(directory: string): Promise<void> {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  for (const segment of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      await fsp.mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = await fsp.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ArchiveSafetyError("Extraction destination contains a link or non-directory");
    }
  }
}

/**
 * Guarded zip extraction stage. Protections: entry-path traversal (zip-slip), entry-count and
 * total-uncompressed-size bombs, free-space precheck. The archive itself is preserved — cleanup
 * is a separate policy decision after verified import.
 */
export async function extractZip(
  archivePath: string,
  destinationDir: string,
  options: ExtractionOptions = {}
): Promise<ExtractionResult> {
  const maxEntries = options.maxEntries ?? 10_000;
  const maxTotalBytes = options.maxTotalBytes ?? 100 * 1024 * 1024 * 1024;

  const zip = new AdmZip(archivePath);
  const entries = zip.getEntries();
  if (entries.length > maxEntries) {
    throw new ArchiveSafetyError(`Archive has ${entries.length} entries (limit ${maxEntries})`);
  }

  let totalBytes = 0;
  for (const entry of entries) {
    totalBytes += entry.header.size;
    if (totalBytes > maxTotalBytes) {
      throw new ArchiveSafetyError(`Uncompressed size exceeds ${maxTotalBytes} bytes`);
    }
  }

  const free = await freeBytes(destinationDir);
  if (free !== null && free < totalBytes + (options.minFreeBytes ?? 0)) {
    throw new ArchiveSafetyError(
      `Insufficient space to extract: need ${totalBytes} bytes, ${free} free`
    );
  }

  const resolvedDest = path.resolve(destinationDir);
  await ensureDirectories(resolvedDest);
  const result: ExtractionResult = { extractedFiles: [], skipped: [] };

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const targetPath = path.resolve(resolvedDest, entry.entryName);
    // zip-slip guard: every entry must resolve strictly inside the destination
    if (targetPath === resolvedDest || !targetPath.startsWith(resolvedDest + path.sep)) {
      result.skipped.push({ entry: entry.entryName, reason: "path traversal outside destination" });
      continue;
    }
    const unixType = (entry.attr >>> 16) & 0o170000;
    if (unixType === 0o120000) {
      result.skipped.push({ entry: entry.entryName, reason: "archive symlink entry" });
      continue;
    }
    await ensureDirectories(path.dirname(targetPath));
    // Extraction never replaces an occupant, including hardlinks and symlinks.
    // The caller must retain exclusive ownership of the destination during extraction.
    let file;
    try {
      file = await fsp.open(
        targetPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600
      );
    } catch (error) {
      if (["EEXIST", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
        throw new ArchiveSafetyError("Extraction target already exists or is a link");
      throw error;
    }
    try {
      await file.writeFile(entry.getData());
    } finally {
      await file.close();
    }
    result.extractedFiles.push(targetPath);
  }
  return result;
}
