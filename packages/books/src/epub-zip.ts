import fsp from "node:fs/promises";
import AdmZip from "adm-zip";

/**
 * EPUBs are ZIP files, so every metadata read is also a decompression boundary. Keep the limits in
 * one reader so identification and cover extraction cannot accidentally apply different safety
 * policies.
 */
export interface EpubZipBudget {
  maxArchiveBytes: number;
  maxEntries: number;
  maxTotalExpandedBytes: number;
  maxEntryExpandedBytes: number;
  maxCompressionRatio: number;
  compressionRatioFloorBytes: number;
}

export const DEFAULT_EPUB_ZIP_BUDGET: Readonly<EpubZipBudget> = Object.freeze({
  maxArchiveBytes: 512 * 1024 * 1024,
  maxEntries: 10_000,
  maxTotalExpandedBytes: 1024 * 1024 * 1024,
  maxEntryExpandedBytes: 128 * 1024 * 1024,
  maxCompressionRatio: 200,
  compressionRatioFloorBytes: 64 * 1024,
});

export const EPUB_ENTRY_READ_LIMITS = Object.freeze({
  mimetype: 256,
  containerXml: 1024 * 1024,
  opf: 8 * 1024 * 1024,
  cover: 32 * 1024 * 1024,
});

export class EpubArchiveSafetyError extends Error {
  readonly code = "EPUB_ARCHIVE_UNSAFE";

  constructor(message: string) {
    super(message);
    this.name = "EpubArchiveSafetyError";
  }
}

function assertSafeSize(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new EpubArchiveSafetyError(`EPUB ${label} has an invalid ZIP size`);
  }
}

function validateBudget(budget: EpubZipBudget): void {
  for (const [key, value] of Object.entries(budget)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`invalid EPUB ZIP budget ${key}`);
    }
  }
}

function validateCentralDirectory(bytes: Buffer, budget: EpubZipBudget): void {
  // The ordinary EOCD record is at least 22 bytes and can be followed by at most a 65,535-byte
  // comment. Reading its entry count before constructing AdmZip prevents a tiny archive from first
  // allocating an attacker-selected number of entry objects.
  const earliestOffset = Math.max(0, bytes.byteLength - 22 - 0xffff);
  let eocdOffset = -1;
  for (let offset = bytes.byteLength - 22; offset >= earliestOffset; offset -= 1) {
    if (bytes.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = bytes.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === bytes.byteLength) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new EpubArchiveSafetyError("EPUB has no valid ZIP end record");

  const diskNumber = bytes.readUInt16LE(eocdOffset + 4);
  const centralDirectoryDisk = bytes.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocdOffset + 8);
  const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = bytes.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = bytes.readUInt32LE(eocdOffset + 16);
  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new EpubArchiveSafetyError("multi-disk EPUB ZIP archives are not supported");
  }
  if (
    totalEntries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff
  ) {
    throw new EpubArchiveSafetyError("ZIP64 EPUB archives exceed the supported inspection budget");
  }
  if (totalEntries > budget.maxEntries) {
    throw new EpubArchiveSafetyError(
      `EPUB contains ${totalEntries} ZIP entries (limit ${budget.maxEntries})`
    );
  }
  if (
    centralDirectoryOffset > eocdOffset ||
    centralDirectorySize > eocdOffset - centralDirectoryOffset
  ) {
    throw new EpubArchiveSafetyError("EPUB central directory lies outside the archive");
  }
}

export class BoundedEpubZip {
  readonly #entries: AdmZip.IZipEntry[];

  constructor(
    private readonly zip: AdmZip,
    private readonly budget: EpubZipBudget
  ) {
    this.#entries = zip.getEntries();
    this.#validateDirectory();
  }

  getEntry(name: string): AdmZip.IZipEntry | null {
    return this.zip.getEntry(name);
  }

  getEntries(): readonly AdmZip.IZipEntry[] {
    return this.#entries;
  }

  readText(entry: AdmZip.IZipEntry, maxBytes: number, purpose: string): string {
    return this.readBytes(entry, maxBytes, purpose).toString("utf8");
  }

  readBytes(entry: AdmZip.IZipEntry, maxBytes: number, purpose: string): Buffer {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new TypeError(`invalid EPUB ${purpose} read limit`);
    }
    const declaredSize = entry.header.size;
    assertSafeSize(declaredSize, `entry "${entry.entryName}"`);
    if (declaredSize > maxBytes) {
      throw new EpubArchiveSafetyError(
        `EPUB ${purpose} entry "${entry.entryName}" expands to ${declaredSize} bytes (limit ${maxBytes})`
      );
    }

    const bytes = this.zip.readFile(entry);
    if (!bytes) {
      throw new EpubArchiveSafetyError(`EPUB ${purpose} entry "${entry.entryName}" is unreadable`);
    }
    if (bytes.byteLength > maxBytes || bytes.byteLength !== declaredSize) {
      throw new EpubArchiveSafetyError(
        `EPUB ${purpose} entry "${entry.entryName}" expanded size does not match its reviewed ZIP header`
      );
    }
    return bytes;
  }

  #validateDirectory(): void {
    if (this.#entries.length > this.budget.maxEntries) {
      throw new EpubArchiveSafetyError(
        `EPUB contains ${this.#entries.length} ZIP entries (limit ${this.budget.maxEntries})`
      );
    }

    let totalExpandedBytes = 0;
    for (const entry of this.#entries) {
      if (entry.isDirectory) continue;
      const expandedBytes = entry.header.size;
      const compressedBytes = entry.header.compressedSize;
      assertSafeSize(expandedBytes, `entry "${entry.entryName}"`);
      assertSafeSize(compressedBytes, `entry "${entry.entryName}" compressed data`);
      // @types/adm-zip misspells this runtime getter as `encripted`. The general-purpose ZIP flag is
      // authoritative and works across both the current runtime and older type declarations.
      if ((entry.header.flags & 0x1) !== 0) {
        throw new EpubArchiveSafetyError(
          `EPUB entry "${entry.entryName}" is encrypted and cannot be inspected safely`
        );
      }
      if (expandedBytes > this.budget.maxEntryExpandedBytes) {
        throw new EpubArchiveSafetyError(
          `EPUB entry "${entry.entryName}" expands to ${expandedBytes} bytes (per-entry limit ${this.budget.maxEntryExpandedBytes})`
        );
      }
      if (expandedBytes >= this.budget.compressionRatioFloorBytes) {
        const ratio =
          compressedBytes === 0 ? Number.POSITIVE_INFINITY : expandedBytes / compressedBytes;
        if (ratio > this.budget.maxCompressionRatio) {
          throw new EpubArchiveSafetyError(
            `EPUB entry "${entry.entryName}" compression ratio ${ratio.toFixed(1)} exceeds limit ${this.budget.maxCompressionRatio}`
          );
        }
      }
      if (totalExpandedBytes > Number.MAX_SAFE_INTEGER - expandedBytes) {
        throw new EpubArchiveSafetyError("EPUB expanded-size total exceeds safe integer range");
      }
      totalExpandedBytes += expandedBytes;
      if (totalExpandedBytes > this.budget.maxTotalExpandedBytes) {
        throw new EpubArchiveSafetyError(
          `EPUB expands to ${totalExpandedBytes} bytes in total (limit ${this.budget.maxTotalExpandedBytes})`
        );
      }
    }
  }
}

/** Open one stable file handle, bound its compressed bytes, then validate every central-directory entry. */
export async function openBoundedEpubZip(
  filePath: string,
  budget: EpubZipBudget = DEFAULT_EPUB_ZIP_BUDGET
): Promise<BoundedEpubZip> {
  validateBudget(budget);
  const handle = await fsp.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new EpubArchiveSafetyError("EPUB path is not a regular file");
    if (stat.size > budget.maxArchiveBytes) {
      throw new EpubArchiveSafetyError(
        `EPUB archive is ${stat.size} bytes (compressed-size limit ${budget.maxArchiveBytes})`
      );
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength !== stat.size || bytes.byteLength > budget.maxArchiveBytes) {
      throw new EpubArchiveSafetyError("EPUB archive changed while it was being inspected");
    }
    validateCentralDirectory(bytes, budget);
    return new BoundedEpubZip(new AdmZip(bytes), budget);
  } finally {
    await handle.close();
  }
}
