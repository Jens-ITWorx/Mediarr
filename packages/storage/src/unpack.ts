import { nativeZipCrc } from "./nativeMedia.js";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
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
import { matchesRarFacts, readRarFacts, type RarFacts } from "./rar-headers.js";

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
  /** A completed stage this grab already owns for the unchanged source; reused, not re-extracted. */
  readonly resumedStage?: ResumedUnpackStage;
}

export interface ResumedUnpackStage {
  stagingPath: string;
  archives: PreparedImportOutput["archives"];
  extractedFiles: string[];
  extractedBytes: number;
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
    if (reservation?.resumedStage) {
      const resumed = reservation.resumedStage;
      // An interruption after staging (a deploy) left this grab's finished stage; import from it.
      if (!path.resolve(resumed.stagingPath).startsWith(path.resolve(options.stagingRoot) + path.sep)) {
        throw new GeneralUnpackError(
          "refusing to reuse an unpack stage outside its staging root",
          "OUTPUT_VERIFICATION_FAILED"
        );
      }
      return {
        sourcePath,
        outputPath: resumed.stagingPath,
        staged: true,
        archives: resumed.archives,
        extractedFiles: resumed.extractedFiles,
        totalUncompressedBytes: resumed.extractedBytes,
        cleanupRoot: resumed.stagingPath,
        stagingRoot: options.stagingRoot,
        reservation,
      };
    }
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
      maxOutputBytes == null
        ? {}
        : { outputGuard: { directory: destinationDir, maxBytes: maxOutputBytes } }
    );
  }
}

/**
 * RAR (4 and 5) and 7z through `bsdtar` (libarchive, BSD licence), which refuses to write outside the
 * destination. A split RAR set is one continuous stream, so its volumes are fed in order over stdin.
 * Completeness and checksums of RAR content are judged here from its headers (see rar-headers.ts).
 */
export class SystemBsdtarTool implements ExternalArchiveTool {
  constructor(
    private readonly command = process.env.MEDIARR_BSDTAR_PATH ?? "bsdtar",
    private readonly timeoutMs = MAX_ARCHIVE_EXTRACTION_TIMEOUT_MS
  ) {}

  async available(signal?: AbortSignal): Promise<boolean> {
    try {
      await runCommand(this.command, ["--version"], signal, 1024 * 1024, ARCHIVE_INSPECTION_TIMEOUT_MS);
      return true;
    } catch {
      return false;
    }
  }

  async inspect(archivePath: string, signal?: AbortSignal): Promise<ArchiveEntryDescriptor[]> {
    const input = await archiveInput(archivePath);
    // A split set is read to its end to list it, so its time limit follows its size.
    const timeout = input.volumes
      ? archiveExtractionTimeoutMs(input.bytes, this.timeoutMs)
      : ARCHIVE_INSPECTION_TIMEOUT_MS;
    const entries = parseBsdtarListing(
      await this.#run(
        this.command,
        ["--numeric-owner", "-tvf", input.file],
        signal,
        16 * 1024 * 1024,
        timeout,
        { env: UTF8_ENVIRONMENT, ...(input.volumes ? { stdin: input.volumes } : {}) }
      )
    );
    if (entries.length === 0)
      throw new GeneralUnpackError("the archive lists no files", "EXTRACTION_FAILED");
    return entries;
  }

  async extract(
    archivePath: string,
    destinationDir: string,
    signal?: AbortSignal,
    maxOutputBytes?: number
  ): Promise<void> {
    const input = await archiveInput(archivePath);
    await this.#run(
      this.command,
      ["-xf", input.file, "--no-same-owner", "--no-same-permissions", "-C", destinationDir],
      signal,
      4 * 1024 * 1024,
      archiveExtractionTimeoutMs(maxOutputBytes, this.timeoutMs),
      {
        env: UTF8_ENVIRONMENT,
        ...(input.volumes ? { stdin: input.volumes } : {}),
        ...(maxOutputBytes == null
          ? {}
          : { outputGuard: { directory: destinationDir, maxBytes: maxOutputBytes } }),
      }
    );
    if (input.facts && !(await matchesRarFacts(input.facts, await walkRegularFiles(destinationDir), signal)))
      throw new GeneralUnpackError("the archive is damaged: a file failed its checksum", "EXTRACTION_FAILED");
  }

  /** Reads one file of a single-volume archive into memory, at most `maxBytes`; writes nothing. */
  async readEntry(
    archivePath: string,
    choose: (paths: string[]) => string | undefined,
    maxBytes: number,
    signal?: AbortSignal
  ): Promise<Buffer | null> {
    const files = (await this.inspect(archivePath, signal)).filter((entry) => entry.kind === "file");
    const chosen = choose(files.map((entry) => entry.path));
    const entry = files.find((file) => file.path === chosen);
    if (!entry || entry.uncompressedSize > maxBytes) return null;
    const bytes = await runCommandBytes(
      this.command,
      // Names are patterns to bsdtar; every special character is escaped.
      ["-xOqf", path.resolve(archivePath), "--", entry.path.replace(/[\\*?[\]]/g, "\\$&")],
      signal,
      maxBytes + 64 * 1024,
      ARCHIVE_INSPECTION_TIMEOUT_MS,
      { env: UTF8_ENVIRONMENT }
    );
    return bytes.length === entry.uncompressedSize ? bytes : null;
  }

  /** A format this tool does not know says nothing about the archive; it is not reported as damaged. */
  async #run(...args: Parameters<typeof runCommand>): Promise<string> {
    try {
      return await runCommand(...args);
    } catch (error) {
      if (error instanceof Error && /support unavailable|unsupported/i.test(error.message))
        throw new GeneralUnpackError(
          `bsdtar cannot read this kind of archive: ${error.message}`,
          "EXTRACTOR_UNAVAILABLE"
        );
      throw error;
    }
  }
}

/** Names outside ASCII are only read and written correctly in a UTF-8 locale. */
const UTF8_ENVIRONMENT = { LC_ALL: "C.UTF-8" };

/** The first tool the host offers: bsdtar from the Mediarr image, else an operator's own 7z. */
export class SystemArchiveTool implements ExternalArchiveTool {
  constructor(
    private readonly bsdtar: ExternalArchiveTool = new SystemBsdtarTool(),
    private readonly sevenZip: ExternalArchiveTool = new SystemSevenZipTool(),
    /** a configured 7z path is the operator's explicit choice */
    private readonly preferSevenZip = Boolean(process.env.MEDIARR_7Z_PATH)
  ) {}

  async available(signal?: AbortSignal): Promise<boolean> {
    return (await this.bsdtar.available(signal)) || (await this.sevenZip.available(signal));
  }

  async #required(archivePath: string, signal?: AbortSignal): Promise<ExternalArchiveTool> {
    const sevenZipFirst =
      this.preferSevenZip ||
      ((await detectGeneralArchiveFormat(archivePath)) === "rar" &&
        (await readRarFacts([archivePath])).solid);
    const order = sevenZipFirst ? [this.sevenZip, this.bsdtar] : [this.bsdtar, this.sevenZip];
    for (const tool of order) if (await tool.available(signal)) return tool;
    throw new GeneralUnpackError("RAR/7z extractor unavailable", "EXTRACTOR_UNAVAILABLE");
  }

  async inspect(archivePath: string, signal?: AbortSignal): Promise<ArchiveEntryDescriptor[]> {
    return (await this.#required(archivePath, signal)).inspect(archivePath, signal);
  }

  async extract(
    archivePath: string,
    destinationDir: string,
    signal?: AbortSignal,
    maxOutputBytes?: number
  ): Promise<void> {
    await (await this.#required(archivePath, signal)).extract(archivePath, destinationDir, signal, maxOutputBytes);
  }
}

/**
 * The volumes of a split RAR set in reading order, or the single file itself. Both naming styles:
 * `x.part01.rar, x.part02.rar …` and `x.rar, x.r00 … x.r99, x.s00 …`.
 */
export async function rarVolumes(archivePath: string): Promise<string[]> {
  const directory = path.dirname(archivePath);
  const name = path.basename(archivePath);
  const modern = /^(.*\.part)(\d+)(\.rar)$/i.exec(name);
  const classic = modern ? null : /^(.*\.)rar$/i.exec(name);
  if (!modern && !classic) return [archivePath];
  const prefix = (modern ?? classic)![1]!.toLowerCase();
  const found: { name: string; order: number }[] = [];
  for (const candidate of await fsp.readdir(directory)) {
    const lower = candidate.toLowerCase();
    if (!lower.startsWith(prefix)) continue;
    const rest = lower.slice(prefix.length);
    if (modern) {
      const number = /^(\d+)\.rar$/.exec(rest);
      if (number) found.push({ name: candidate, order: Number(number[1]) });
    } else {
      const volume = /^([r-z])(\d{2})$/.exec(rest);
      if (volume)
        found.push({
          name: candidate,
          order: 1 + (volume[1]!.charCodeAt(0) - 114) * 100 + Number(volume[2]),
        });
    }
  }
  if (classic) found.push({ name, order: 0 });
  found.sort((left, right) => left.order - right.order);
  const first = found[0]?.order ?? 0;
  const missing = found.findIndex((volume, index) => volume.order !== first + index);
  if (missing > 0 || (modern && first !== 1))
    throw new GeneralUnpackError(
      `a part of this split archive is missing before ${found[Math.max(missing, 0)]!.name}`,
      "EXTRACTION_FAILED"
    );
  return found.map((volume) => path.join(directory, volume.name));
}

async function archiveInput(
  archivePath: string
): Promise<{ file: string; volumes?: string[]; bytes: number; facts: RarFacts | null }> {
  const volumes = await rarVolumes(archivePath);
  let facts: RarFacts | null = null;
  if ((await detectGeneralArchiveFormat(volumes[0]!)) === "rar") {
    facts = await readRarFacts(volumes);
    if (facts.encrypted)
      throw new GeneralUnpackError("this archive is protected with a password", "EXTRACTION_FAILED");
    if (facts.solid)
      throw new GeneralUnpackError(
        "this RAR uses solid compression, which bsdtar cannot read; a configured 7z can",
        "EXTRACTOR_UNAVAILABLE"
      );
    if (facts.incomplete)
      throw new GeneralUnpackError(
        `the part after ${path.basename(volumes.at(-1)!)} of this split archive is missing`,
        "EXTRACTION_FAILED"
      );
    if (facts.truncated)
      throw new GeneralUnpackError("this archive ends too early; the download is incomplete", "EXTRACTION_FAILED");
  }
  if (volumes.length < 2) return { file: path.resolve(archivePath), bytes: 0, facts };
  let bytes = 0;
  for (const volume of volumes) bytes += (await fsp.stat(volume)).size;
  return { file: "-", volumes, bytes, facts };
}

/** `bsdtar -tv`: mode, links, owner, group, size, date and name; odd characters come as octal. */
export function parseBsdtarListing(output: string): ArchiveEntryDescriptor[] {
  const entries: ArchiveEntryDescriptor[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const match =
      /^([-dlhbcps])\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+[\d:]+ (.+)$/.exec(line);
    if (!match) throw new GeneralUnpackError("unreadable archive listing", "EXTRACTION_FAILED");
    const [, type, size, name] = match as unknown as [string, string, string, string];
    entries.push({
      path: decodeBsdtarName(name),
      uncompressedSize: type === "d" ? 0 : Number(size),
      compressedSize: null,
      kind: type === "d" ? "directory" : type === "-" ? "file" : "symlink",
    });
  }
  return entries;
}

const BSDTAR_ESCAPES: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92 };

function decodeBsdtarName(name: string): string {
  if (!name.includes("\\")) return name;
  const parts: Buffer[] = [];
  let last = 0;
  for (const escape of name.matchAll(/\\([0-7]{3}|[abfnrtv\\])/g)) {
    parts.push(Buffer.from(name.slice(last, escape.index)));
    parts.push(Buffer.from([BSDTAR_ESCAPES[escape[1]!] ?? parseInt(escape[1]!, 8)]));
    last = escape.index + escape[0].length;
  }
  parts.push(Buffer.from(name.slice(last)));
  return Buffer.concat(parts).toString("utf8");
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
  const native = nativeZipCrc(current, bytes);
  if (native !== undefined) return native;
  let crc = current;
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return crc >>> 0;
}

async function* concatenated(files: string[]): AsyncGenerator<Buffer> {
  for (const file of files) for await (const chunk of createReadStream(file)) yield chunk as Buffer;
}

async function runCommand(...args: Parameters<typeof runCommandBytes>): Promise<string> {
  return (await runCommandBytes(...args)).toString("utf8");
}

async function runCommandBytes(
  command: string,
  args: string[],
  signal: AbortSignal | undefined,
  maxOutputBytes: number,
  timeoutMs: number,
  options: {
    outputGuard?: { directory: string; maxBytes: number };
    env?: Record<string, string>;
    /** files written to the tool's stdin one after another */
    stdin?: string[];
  } = {}
): Promise<Buffer> {
  const { outputGuard } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"],
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    let inputError: unknown = null;
    if (options.stdin && child.stdin)
      void pipeline(concatenated(options.stdin), child.stdin).catch((error: NodeJS.ErrnoException) => {
        // The tool may stop reading once it has what it needs; its exit code is then the answer.
        if (error.code === "EPIPE" || error.code === "ERR_STREAM_PREMATURE_CLOSE") return;
        inputError = error;
        child.kill();
      });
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
    // "close", not "exit": the last output may still be on its way when the process is gone.
    child.once("close", (code) => {
      clearGuards();
      if (inputError) reject(inputError);
      else if (code === 0) resolve(Buffer.concat(stdout));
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
