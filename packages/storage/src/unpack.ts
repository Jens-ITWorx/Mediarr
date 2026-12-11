import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  DEFAULT_UNPACK_BUDGET,
  normalizeArchiveEntryPath,
  planArchiveExtraction,
  type ArchiveEntryDescriptor,
  type ArchiveExtractionPlan,
  type UnpackBudget,
} from "./archive-guard.js";
import { freeBytes } from "./fsops.js";

export type GeneralArchiveFormat = "zip" | "rar" | "7z" | "unknown";

export interface UnpackProgress {
  phase: "INSPECTING" | "RESERVING" | "EXTRACTING" | "VERIFYING" | "COMPLETED";
  archive: string | null;
  completedEntries: number;
  totalEntries: number;
  completedBytes: number;
  totalBytes: number;
  depth: number;
}

export interface PreparedImportOutput {
  sourcePath: string;
  outputPath: string;
  staged: boolean;
  archives: { path: string; format: Exclude<GeneralArchiveFormat, "unknown">; depth: number }[];
  extractedFiles: string[];
  totalUncompressedBytes: number;
  /** Only this directory may be removed after the journaled import succeeds. */
  cleanupRoot: string | null;
  /** Ownership boundary used to prove cleanupRoot is an engine-created child. */
  stagingRoot: string | null;
  /** Internal durable reservation handle; cleanup releases it after the journaled import. */
  reservation?: UnpackReservation;
}

export interface ExternalArchiveTool {
  available(signal?: AbortSignal): Promise<boolean>;
  inspect(archivePath: string, signal?: AbortSignal): Promise<ArchiveEntryDescriptor[]>;
  extract(
    archivePath: string,
    destinationDir: string,
    signal?: AbortSignal,
    maxOutputBytes?: number
  ): Promise<void>;
}

/** Durable capacity/state sink supplied by the runtime (normally UnpackOperationJournal). */
export interface UnpackReservation {
  reserve(totalBytes: number, volumeRoot: string): Promise<void>;
  progress(entryCount: number, extractedBytes: number): Promise<void>;
  staged(result: {
    stagingPath: string;
    archiveCount: number;
    entryCount: number;
    extractedBytes: number;
    manifest: unknown;
  }): Promise<void>;
  failed(error: string): Promise<void>;
  release(finalStatus: "imported" | "failed" | "needs_review"): Promise<void>;
}

export interface GeneralUnpackOptions {
  stagingRoot: string;
  authorizeWrite: () => Promise<EffectCapability | null>;
  budget?: Partial<UnpackBudget>;
  minFreeBytes?: number;
  externalTool?: ExternalArchiveTool;
  reservation?: UnpackReservation | (() => Promise<UnpackReservation>);
  signal?: AbortSignal;
  onProgress?: (progress: UnpackProgress) => Promise<void> | void;
}

export class GeneralUnpackError extends Error {
  constructor(
    message: string,
    readonly code:
      | "UNSUPPORTED_ARCHIVE"
      | "UNSAFE_ARCHIVE"
      | "ARCHIVE_BUDGET_EXCEEDED"
      | "INSUFFICIENT_STAGING_SPACE"
      | "EXTRACTOR_UNAVAILABLE"
      | "EXTRACTION_FAILED"
      | "OUTPUT_VERIFICATION_FAILED"
  ) {
    super(message);
    this.name = "GeneralUnpackError";
  }
}

/** Detect container truth by magic bytes; extensions are never trusted as the format authority. */
export async function detectGeneralArchiveFormat(filePath: string): Promise<GeneralArchiveFormat> {
  const handle = await fsp.open(filePath, "r").catch(() => null);
  if (!handle) return "unknown";
  try {
    const bytes = Buffer.alloc(8);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) return "zip";
    if (
      bytesRead >= 7 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x61 &&
      bytes[2] === 0x72 &&
      bytes[3] === 0x21 &&
      bytes[4] === 0x1a &&
      bytes[5] === 0x07
    )
      return "rar";
    if (
      bytesRead >= 6 &&
      bytes[0] === 0x37 &&
      bytes[1] === 0x7a &&
      bytes[2] === 0xbc &&
      bytes[3] === 0xaf &&
      bytes[4] === 0x27 &&
      bytes[5] === 0x1c
    )
      return "7z";
    return "unknown";
  } finally {
    await handle.close();
  }
}

/** 7z auto-discovers subsequent volumes; only the canonical first volume may start an operation. */
export function isPrimaryArchiveVolume(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (/\.part\d+\.rar$/.test(lower)) return /\.part0*1\.rar$/.test(lower);
  if (/\.r\d{2,3}$/.test(lower)) return false;
  if (/\.\d{3}$/.test(lower)) return lower.endsWith(".001");
  if (/\.z\d{2}$/.test(lower)) return false;
  return /\.(?:zip|rar|7z)$/.test(lower);
}

/**
 * Staged, source-preserving release unpacker. It composes with the existing import job: extraction
 * happens under the JobEngine/ResourceGovernor lease, then the caller passes `outputPath` to the
 * normal Media Truth + File Operation Journal pipeline. No source archive is deleted or rewritten.
 */
export async function prepareImportOutput(
  sourcePath: string,
  options: GeneralUnpackOptions
): Promise<PreparedImportOutput> {
  options.signal?.throwIfAborted();
  const candidates = await findArchiveCandidates(sourcePath);
  if (candidates.length === 0) {
    return {
      sourcePath,
      outputPath: sourcePath,
      staged: false,
      archives: [],
      extractedFiles: [],
      totalUncompressedBytes: 0,
      cleanupRoot: null,
      stagingRoot: null,
    };
  }
  const capability = await options.authorizeWrite();
  if (!capability)
    throw new GeneralUnpackError("filesystem write not authorized", "EXTRACTION_FAILED");
  assertCapability(capability, "FILESYSTEM_WRITE", "archive.unpack");
  const budget: UnpackBudget = { ...DEFAULT_UNPACK_BUDGET, ...options.budget };
  let reservation: UnpackReservation | undefined;
  let cleanupRoot: string | null = null;
  try {
    reservation =
      typeof options.reservation === "function" ? await options.reservation() : options.reservation;
    await fsp.mkdir(options.stagingRoot, { recursive: true });
    cleanupRoot = await fsp.mkdtemp(path.join(options.stagingRoot, "mediarr-unpack-"));
    const operation = {
      entries: 0,
      bytes: 0,
      archives: [] as PreparedImportOutput["archives"],
      files: [] as string[],
    };
    const queue = candidates.map((archivePath) => ({ archivePath, depth: 0 }));
    if (queue.length > budget.maxArchives) {
      throw new GeneralUnpackError(
        `release contains ${queue.length} archives (limit ${budget.maxArchives})`,
        "ARCHIVE_BUDGET_EXCEEDED"
      );
    }
    let sequence = 0;
    while (queue.length > 0) {
      options.signal?.throwIfAborted();
      const current = queue.shift()!;
      const format = await detectGeneralArchiveFormat(current.archivePath);
      if (format === "unknown") continue;
      if (current.depth > budget.maxRecursionDepth) {
        throw new GeneralUnpackError(
          `archive nesting exceeds depth ${budget.maxRecursionDepth}: ${current.archivePath}`,
          "ARCHIVE_BUDGET_EXCEEDED"
        );
      }
      await report(options, {
        phase: "INSPECTING",
        archive: current.archivePath,
        completedEntries: operation.entries,
        totalEntries: operation.entries,
        completedBytes: operation.bytes,
        totalBytes: operation.bytes,
        depth: current.depth,
      });

      const inspectedIdentity = await archiveIdentity(current.archivePath);
      const entries =
        format === "zip"
          ? await inspectZip(current.archivePath)
          : await inspectExternal(current.archivePath, options.externalTool, options.signal);
      const planned = planArchiveExtraction(entries, budget, current.depth);
      if (!planned.ok) {
        throw new GeneralUnpackError(
          `${planned.rejection.code}: ${planned.rejection.message}${planned.rejection.entryPath ? ` (${planned.rejection.entryPath})` : ""}`,
          planned.rejection.code.startsWith("BUDGET_")
            ? "ARCHIVE_BUDGET_EXCEEDED"
            : "UNSAFE_ARCHIVE"
        );
      }
      if (
        operation.entries + planned.plan.entries.length > budget.maxEntries ||
        operation.bytes + planned.plan.totalUncompressedBytes > budget.maxTotalUncompressedBytes
      ) {
        throw new GeneralUnpackError(
          "nested archives exceed the operation-wide entry or byte budget",
          "ARCHIVE_BUDGET_EXCEEDED"
        );
      }

      const destination = path.join(cleanupRoot, `archive-${String(sequence++).padStart(3, "0")}`);
      await fsp.mkdir(destination, { recursive: false });
      await reservation?.reserve(
        operation.bytes + planned.plan.totalUncompressedBytes,
        destination
      );
      await ensureStagingCapacity(
        destination,
        planned.plan.totalUncompressedBytes,
        options.minFreeBytes ?? 5 * 1024 ** 3
      );
      await report(options, {
        phase: "RESERVING",
        archive: current.archivePath,
        completedEntries: operation.entries,
        totalEntries: operation.entries + planned.plan.entries.length,
        completedBytes: operation.bytes,
        totalBytes: operation.bytes + planned.plan.totalUncompressedBytes,
        depth: current.depth,
      });
      if ((await archiveIdentity(current.archivePath)) !== inspectedIdentity) {
        throw new GeneralUnpackError(
          `archive source changed between inspection and extraction: ${current.archivePath}`,
          "OUTPUT_VERIFICATION_FAILED"
        );
      }

      if (format === "zip") {
        await extractZipStreaming(
          current.archivePath,
          destination,
          planned.plan,
          options.signal,
          async (done, bytes) => {
            await Promise.all([
              report(options, {
                phase: "EXTRACTING",
                archive: current.archivePath,
                completedEntries: operation.entries + done,
                totalEntries: operation.entries + planned.plan.entries.length,
                completedBytes: operation.bytes + bytes,
                totalBytes: operation.bytes + planned.plan.totalUncompressedBytes,
                depth: current.depth,
              }),
              reservation?.progress(operation.entries + done, operation.bytes + bytes),
            ]);
          }
        );
      } else {
        if (!options.externalTool || !(await options.externalTool.available(options.signal))) {
          throw new GeneralUnpackError(
            `${format} extraction requires a configured 7z-compatible tool`,
            "EXTRACTOR_UNAVAILABLE"
          );
        }
        await options.externalTool.extract(
          current.archivePath,
          destination,
          options.signal,
          planned.plan.totalUncompressedBytes
        );
        await verifyExternalOutput(destination, planned.plan);
        await reservation?.progress(
          operation.entries + planned.plan.entries.length,
          operation.bytes + planned.plan.totalUncompressedBytes
        );
      }

      operation.entries += planned.plan.entries.length;
      operation.bytes += planned.plan.totalUncompressedBytes;
      operation.archives.push({ path: current.archivePath, format, depth: current.depth });
      const produced = await walkRegularFiles(destination);
      operation.files.push(...produced);
      if (current.depth < budget.maxRecursionDepth) {
        const nested = await findArchiveCandidates(destination);
        queue.push(...nested.map((archivePath) => ({ archivePath, depth: current.depth + 1 })));
        if (operation.archives.length + queue.length > budget.maxArchives) {
          throw new GeneralUnpackError(
            `nested archive count exceeds ${budget.maxArchives}`,
            "ARCHIVE_BUDGET_EXCEEDED"
          );
        }
      } else {
        const nested = await findArchiveCandidates(destination);
        if (nested.length > 0) {
          throw new GeneralUnpackError(
            `nested archive remains at maximum depth ${budget.maxRecursionDepth}`,
            "ARCHIVE_BUDGET_EXCEEDED"
          );
        }
      }
    }

    await reservation?.staged({
      stagingPath: cleanupRoot,
      archiveCount: operation.archives.length,
      entryCount: operation.entries,
      extractedBytes: operation.bytes,
      manifest: {
        sourcePath,
        archives: operation.archives,
        extractedFiles: operation.files,
      },
    });
    await report(options, {
      phase: "COMPLETED",
      archive: null,
      completedEntries: operation.entries,
      totalEntries: operation.entries,
      completedBytes: operation.bytes,
      totalBytes: operation.bytes,
      depth: 0,
    });
    return {
      sourcePath,
      outputPath: cleanupRoot,
      staged: true,
      archives: operation.archives,
      extractedFiles: operation.files,
      totalUncompressedBytes: operation.bytes,
      cleanupRoot,
      stagingRoot: options.stagingRoot,
      ...(reservation ? { reservation } : {}),
    };
  } catch (error) {
    if (cleanupRoot)
      await fsp.rm(cleanupRoot, { recursive: true, force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    await reservation?.failed(detail).catch(() => undefined);
    await reservation?.release("failed").catch(() => undefined);
    if (error instanceof GeneralUnpackError) throw error;
    throw new GeneralUnpackError(detail, "EXTRACTION_FAILED");
  }
}

/** Remove only a stage root returned by prepareImportOutput, after journaled import success. */
export async function cleanupPreparedImport(
  prepared: PreparedImportOutput,
  authorizeWrite: () => Promise<EffectCapability | null>
): Promise<void> {
  if (!prepared.cleanupRoot || !prepared.stagingRoot) return;
  const capability = await authorizeWrite();
  if (!capability)
    throw new GeneralUnpackError("filesystem write not authorized", "EXTRACTION_FAILED");
  assertCapability(capability, "FILESYSTEM_WRITE", "archive.unpack.cleanup");
  const stagingRoot = path.resolve(prepared.stagingRoot);
  const cleanupRoot = path.resolve(prepared.cleanupRoot);
  if (!cleanupRoot.startsWith(stagingRoot + path.sep)) {
    throw new GeneralUnpackError(
      "refusing to clean an unpack path outside its staging root",
      "OUTPUT_VERIFICATION_FAILED"
    );
  }
  await fsp.rm(prepared.cleanupRoot, { recursive: true, force: true });
  await prepared.reservation?.release("imported");
}

const ARCHIVE_INSPECTION_TIMEOUT_MS = 30_000;
const MAX_ARCHIVE_EXTRACTION_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** Declared uncompressed bytes set a slow-disk allowance; the enclosing job signal can end it earlier. */
export function archiveExtractionTimeoutMs(
  bytes: number | undefined,
  maximumMs = MAX_ARCHIVE_EXTRACTION_TIMEOUT_MS
): number {
  const ceiling =
    Number.isFinite(maximumMs) && maximumMs > 0
      ? Math.min(MAX_ARCHIVE_EXTRACTION_TIMEOUT_MS, maximumMs)
      : MAX_ARCHIVE_EXTRACTION_TIMEOUT_MS;
  const allowance =
    typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0
      ? Math.ceil(bytes / (5 * 1024 * 1024)) * 1000
      : 0;
  return Math.min(ceiling, 30 * 60 * 1000 + allowance);
}

export class SystemSevenZipTool implements ExternalArchiveTool {
  constructor(
    private readonly command = process.env.MEDIARR_7Z_PATH ?? "7z",
    private readonly timeoutMs = MAX_ARCHIVE_EXTRACTION_TIMEOUT_MS
  ) {}

  async available(signal?: AbortSignal): Promise<boolean> {
    try {
      await runCommand(
        this.command,
        ["i"],
        signal,
        1024 * 1024,
        Math.min(ARCHIVE_INSPECTION_TIMEOUT_MS, this.timeoutMs)
      );
      return true;
    } catch {
      return false;
    }
  }

  async inspect(archivePath: string, signal?: AbortSignal): Promise<ArchiveEntryDescriptor[]> {
    const output = await runCommand(
      this.command,
      ["l", "-slt", "-ba", "-sccUTF-8", "--", archivePath],
      signal,
      16 * 1024 * 1024,
      Math.min(ARCHIVE_INSPECTION_TIMEOUT_MS, this.timeoutMs)
    );
    return parseSevenZipListing(output);
  }

  async extract(
    archivePath: string,
    destinationDir: string,
    signal?: AbortSignal,
    maxOutputBytes?: number
  ): Promise<void> {
    await runCommand(
      this.command,
      ["x", "-y", "-aoa", "-sccUTF-8", `-o${destinationDir}`, "--", archivePath],
      signal,
      4 * 1024 * 1024,
      archiveExtractionTimeoutMs(maxOutputBytes, this.timeoutMs),
      maxOutputBytes == null ? undefined : { directory: destinationDir, maxBytes: maxOutputBytes }
    );
  }
}

export function parseSevenZipListing(output: string): ArchiveEntryDescriptor[] {
  const records = output.replace(/\r\n/g, "\n").split(/\n\s*\n/);
  const entries: ArchiveEntryDescriptor[] = [];
  for (const record of records) {
    const fields = new Map<string, string>();
    for (const line of record.split("\n")) {
      const split = line.indexOf(" = ");
      if (split > 0) fields.set(line.slice(0, split).trim(), line.slice(split + 3));
    }
    const entryPath = fields.get("Path");
    if (!entryPath) continue;
    const attributes = fields.get("Attributes") ?? "";
    const folder = fields.get("Folder") === "+" || attributes.startsWith("D");
    const link = fields.has("Symbolic Link") || fields.has("Hard Link");
    entries.push({
      path: entryPath,
      uncompressedSize: numericField(fields.get("Size")),
      compressedSize: numericField(fields.get("Packed Size"), null),
      kind: link ? "symlink" : folder ? "directory" : "file",
    });
  }
  return entries;
}

async function inspectExternal(
  archivePath: string,
  tool: ExternalArchiveTool | undefined,
  signal: AbortSignal | undefined
): Promise<ArchiveEntryDescriptor[]> {
  if (!tool || !(await tool.available(signal))) {
    throw new GeneralUnpackError("RAR/7z extractor unavailable", "EXTRACTOR_UNAVAILABLE");
  }
  return tool.inspect(archivePath, signal);
}

async function inspectZip(archivePath: string): Promise<ArchiveEntryDescriptor[]> {
  const zip = await openZip(archivePath);
  return new Promise((resolve, reject) => {
    const entries: ArchiveEntryDescriptor[] = [];
    zip.on("entry", (entry: Entry) => {
      entries.push({
        path: entry.fileName,
        uncompressedSize: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
        kind: zipEntryKind(entry),
      });
      zip.readEntry();
    });
    zip.once("end", () => resolve(entries));
    zip.once("error", reject);
    zip.readEntry();
  });
}

/** Inspect a ZIP without buffering its payload and approve its complete central directory. */
export async function planZipArchive(
  archivePath: string,
  budget: Readonly<UnpackBudget> = DEFAULT_UNPACK_BUDGET
): Promise<ArchiveExtractionPlan> {
  const result = planArchiveExtraction(await inspectZip(archivePath), budget);
  if (!result.ok) {
    const budgetFailure = result.rejection.code.startsWith("BUDGET_");
    throw new GeneralUnpackError(
      `${result.rejection.code}: ${result.rejection.message}`,
      budgetFailure ? "ARCHIVE_BUDGET_EXCEEDED" : "UNSAFE_ARCHIVE"
    );
  }
  return result.plan;
}

/** Stream and CRC-check selected approved ZIP entries without materializing them in memory. */
export async function verifyZipArchiveEntries(
  archivePath: string,
  plan: ArchiveExtractionPlan,
  select: (entryPath: string) => boolean,
  signal?: AbortSignal
): Promise<void> {
  await visitZipArchive(
    archivePath,
    plan,
    select,
    async (input, entry, approved) => {
      let actualBytes = 0;
      let crc = 0xffffffff;
      for await (const chunk of input) {
        signal?.throwIfAborted();
        const bytes = chunk as Buffer;
        actualBytes += bytes.length;
        if (actualBytes > approved.uncompressedBytes) {
          throw new GeneralUnpackError(
            `ZIP entry exceeded its declared size: ${approved.path}`,
            "OUTPUT_VERIFICATION_FAILED"
          );
        }
        crc = updateCrc32(crc, bytes);
      }
      if (
        actualBytes !== approved.uncompressedBytes ||
        (crc ^ 0xffffffff) >>> 0 !== entry.crc32 >>> 0
      ) {
        throw new GeneralUnpackError(
          `ZIP size/CRC mismatch for ${approved.path}`,
          "OUTPUT_VERIFICATION_FAILED"
        );
      }
    },
    signal
  );
}

/** Read one approved ZIP entry with an explicit caller-owned byte ceiling. */
export async function readZipArchiveEntryBounded(
  archivePath: string,
  plan: ArchiveExtractionPlan,
  select: (entryPath: string) => boolean,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Buffer | null> {
  let result: Buffer | null = null;
  await visitZipArchive(
    archivePath,
    plan,
    (entryPath) => result === null && select(entryPath),
    async (input, entry, approved) => {
      if (approved.uncompressedBytes > maxBytes) {
        throw new GeneralUnpackError(
          `ZIP entry exceeds bounded read limit: ${approved.path}`,
          "ARCHIVE_BUDGET_EXCEEDED"
        );
      }
      const chunks: Buffer[] = [];
      let actualBytes = 0;
      let crc = 0xffffffff;
      for await (const chunk of input) {
        signal?.throwIfAborted();
        const bytes = Buffer.from(chunk as Buffer);
        actualBytes += bytes.length;
        if (actualBytes > maxBytes || actualBytes > approved.uncompressedBytes) {
          throw new GeneralUnpackError(
            `ZIP entry exceeded bounded read limit: ${approved.path}`,
            "OUTPUT_VERIFICATION_FAILED"
          );
        }
        chunks.push(bytes);
        crc = updateCrc32(crc, bytes);
      }
      if (
        actualBytes !== approved.uncompressedBytes ||
        (crc ^ 0xffffffff) >>> 0 !== entry.crc32 >>> 0
      ) {
        throw new GeneralUnpackError(
          `ZIP size/CRC mismatch for ${approved.path}`,
          "OUTPUT_VERIFICATION_FAILED"
        );
      }
      result = Buffer.concat(chunks, actualBytes);
    },
    signal
  );
  return result;
}

async function visitZipArchive(
  archivePath: string,
  plan: ArchiveExtractionPlan,
  select: (entryPath: string) => boolean,
  visit: (
    input: NodeJS.ReadableStream,
    entry: Entry,
    approved: ArchiveExtractionPlan["entries"][number]
  ) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const zip = await openZip(archivePath);
  await new Promise<void>((resolve, reject) => {
    let index = 0;
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(error);
    };
    zip.once("error", fail);
    zip.once("end", () => {
      if (settled) return;
      if (index !== plan.entries.length)
        return fail(
          new GeneralUnpackError(
            "ZIP entry count changed after inspection",
            "OUTPUT_VERIFICATION_FAILED"
          )
        );
      settled = true;
      resolve();
    });
    zip.on("entry", (entry: Entry) => {
      void (async () => {
        signal?.throwIfAborted();
        const approved = plan.entries[index++];
        const normalized = normalizeArchiveEntryPath(entry.fileName);
        if (
          !approved ||
          !normalized.ok ||
          normalized.path !== approved.path ||
          zipEntryKind(entry) !== approved.kind ||
          entry.uncompressedSize !== approved.uncompressedBytes
        ) {
          throw new GeneralUnpackError(
            "ZIP central directory changed after inspection",
            "OUTPUT_VERIFICATION_FAILED"
          );
        }
        if (approved.kind === "file" && select(approved.path)) {
          await visit(await openZipEntry(zip, entry), entry, approved);
        }
        zip.readEntry();
      })().catch(fail);
    });
    zip.readEntry();
  });
}

async function extractZipStreaming(
  archivePath: string,
  destinationDir: string,
  plan: ArchiveExtractionPlan,
  signal: AbortSignal | undefined,
  progress: (completedEntries: number, completedBytes: number) => Promise<void>
): Promise<void> {
  const zip = await openZip(archivePath);
  await new Promise<void>((resolve, reject) => {
    let completedEntries = 0;
    let completedBytes = 0;
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(error);
    };
    zip.once("error", fail);
    zip.once("end", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    zip.on("entry", (entry: Entry) => {
      void (async () => {
        signal?.throwIfAborted();
        const approved = plan.entries[completedEntries];
        const normalized = normalizeArchiveEntryPath(entry.fileName);
        if (!approved || !normalized.ok || normalized.path !== approved.path) {
          throw new GeneralUnpackError(
            "ZIP central directory changed between inspection and extraction",
            "OUTPUT_VERIFICATION_FAILED"
          );
        }
        const target = path.join(destinationDir, ...approved.segments);
        if (approved.kind === "directory") {
          await fsp.mkdir(target, { recursive: true });
        } else {
          await fsp.mkdir(path.dirname(target), { recursive: true });
          const input = await openZipEntry(zip, entry);
          let crc = 0xffffffff;
          input.on("data", (chunk: Buffer | Uint8Array) => {
            crc = updateCrc32(crc, chunk);
          });
          await pipeline(input, createWriteStream(target, { flags: "wx", mode: 0o600 }), {
            ...(signal ? { signal } : {}),
          });
          const actual = (await fsp.stat(target)).size;
          if (actual !== approved.uncompressedBytes) {
            throw new GeneralUnpackError(
              `extracted size mismatch for ${approved.path}: ${actual}/${approved.uncompressedBytes}`,
              "OUTPUT_VERIFICATION_FAILED"
            );
          }
          const actualCrc = (crc ^ 0xffffffff) >>> 0;
          if (actualCrc !== entry.crc32 >>> 0) {
            throw new GeneralUnpackError(
              `CRC mismatch for ${approved.path}`,
              "OUTPUT_VERIFICATION_FAILED"
            );
          }
          completedBytes += actual;
        }
        completedEntries++;
        await progress(completedEntries, completedBytes);
        zip.readEntry();
      })().catch(fail);
    });
    zip.readEntry();
  });
}

async function verifyExternalOutput(
  destinationDir: string,
  plan: ArchiveExtractionPlan
): Promise<void> {
  const expected = new Map(
    plan.entries
      .filter((entry) => entry.kind === "file")
      .map((entry) => [entry.path.toLocaleLowerCase("en-US"), entry.uncompressedBytes])
  );
  const files = await walkRegularFiles(destinationDir);
  if (files.length !== expected.size) {
    throw new GeneralUnpackError(
      `external extractor produced ${files.length} files; expected ${expected.size}`,
      "OUTPUT_VERIFICATION_FAILED"
    );
  }
  for (const file of files) {
    const relative = path.relative(destinationDir, file).split(path.sep).join("/");
    const wanted = expected.get(relative.toLocaleLowerCase("en-US"));
    const actual = (await fsp.stat(file)).size;
    if (wanted == null || wanted !== actual) {
      throw new GeneralUnpackError(
        `unexpected or size-mismatched extracted file: ${relative}`,
        "OUTPUT_VERIFICATION_FAILED"
      );
    }
  }
}

async function findArchiveCandidates(inputPath: string): Promise<string[]> {
  const input = await fsp.lstat(inputPath).catch(() => null);
  if (!input || input.isSymbolicLink()) return [];
  if (input.isFile()) return isPrimaryArchiveVolume(path.basename(inputPath)) ? [inputPath] : [];
  if (!input.isDirectory()) return [];
  const files = await walkRegularFiles(inputPath, 6);
  return files.filter((file) => isPrimaryArchiveVolume(path.basename(file))).sort();
}

async function walkRegularFiles(root: string, maxDepth = 32): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new GeneralUnpackError(
          `symlink output rejected: ${full}`,
          "OUTPUT_VERIFICATION_FAILED"
        );
      }
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) files.push(full);
      else
        throw new GeneralUnpackError(
          `non-regular output rejected: ${full}`,
          "OUTPUT_VERIFICATION_FAILED"
        );
    }
  };
  await walk(root, 0);
  return files;
}

async function ensureStagingCapacity(
  destinationDir: string,
  bytes: number,
  headroom: number
): Promise<void> {
  const free = await freeBytes(destinationDir);
  if (free !== null && free < bytes + headroom) {
    throw new GeneralUnpackError(
      `staging has ${free} bytes free; extraction needs ${bytes} plus ${headroom} headroom`,
      "INSUFFICIENT_STAGING_SPACE"
    );
  }
}

function zipEntryKind(entry: Entry): NonNullable<ArchiveEntryDescriptor["kind"]> {
  if (entry.fileName.endsWith("/")) return "directory";
  const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
  if ((unixMode & 0o170000) === 0o120000) return "symlink";
  return "file";
}

function openZip(archivePath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      archivePath,
      {
        lazyEntries: true,
        autoClose: true,
        decodeStrings: true,
        validateEntrySizes: true,
        strictFileNames: true,
      },
      (error, zip) => (error || !zip ? reject(error ?? new Error("cannot open ZIP")) : resolve(zip))
    );
  });
}

function openZipEntry(zip: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) =>
      error || !stream ? reject(error ?? new Error("cannot read ZIP entry")) : resolve(stream)
    );
  });
}

function numericField(value: string | undefined, missing: null): number | null;
function numericField(value: string | undefined, missing?: 0): number;
function numericField(value: string | undefined, missing: number | null = 0): number | null {
  if (value == null || value.trim() === "") return missing;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : Number.NaN;
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++)
    value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function updateCrc32(current: number, bytes: Uint8Array): number {
  let crc = current;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return crc >>> 0;
}

function runCommand(
  command: string,
  args: string[],
  signal: AbortSignal | undefined,
  maxOutputBytes: number,
  timeoutMs: number,
  outputGuard?: { directory: string; maxBytes: number }
): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let monitorBusy = false;
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`archive tool exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    const monitor = outputGuard
      ? setInterval(() => {
          if (monitorBusy) return;
          monitorBusy = true;
          void directoryBytes(outputGuard.directory)
            .then((bytes) => {
              if (bytes > outputGuard.maxBytes) {
                child.kill();
                reject(
                  new Error(
                    `archive tool exceeded declared output budget ${bytes}/${outputGuard.maxBytes}`
                  )
                );
              }
            })
            .catch((error) => {
              child.kill();
              reject(error);
            })
            .finally(() => {
              monitorBusy = false;
            });
        }, 250)
      : null;
    const onAbort = (): void => {
      child.kill();
    };
    const clearGuards = (): void => {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timeout);
      if (monitor) clearInterval(monitor);
    };
    const collect = (target: Buffer[], chunk: Buffer): void => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        child.kill();
        reject(new Error("archive tool output exceeded its safety limit"));
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.once("error", (error) => {
      clearGuards();
      reject(error);
    });
    child.once("exit", (code) => {
      clearGuards();
      if (code === 0) resolve(Buffer.concat(stdout).toString("utf8"));
      else
        reject(
          new Error(
            `archive tool exited ${code ?? "without status"}: ${Buffer.concat(stderr).toString("utf8").slice(0, 2_000)}`
          )
        );
    });
    if (signal) {
      if (signal.aborted) child.kill();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function directoryBytes(root: string): Promise<number> {
  let total = 0;
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        total = Number.POSITIVE_INFINITY;
        return;
      }
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) total += (await fsp.stat(full)).size;
      else total = Number.POSITIVE_INFINITY;
    }
  };
  await walk(root);
  return total;
}

async function archiveIdentity(filePath: string): Promise<string> {
  const stat = await fsp.lstat(filePath, { bigint: true });
  if (!stat.isFile()) {
    throw new GeneralUnpackError(
      `archive source is no longer a regular file: ${filePath}`,
      "OUTPUT_VERIFICATION_FAILED"
    );
  }
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

async function report(options: GeneralUnpackOptions, progress: UnpackProgress): Promise<void> {
  await options.onProgress?.(progress);
}
