import { createHash } from "node:crypto";
import type { EffectCapability } from "@mediarr/effects";
import { readFile, mkdtemp, rm, stat, readdir, lstat, open } from "node:fs/promises";
import { createReadStream, openSync, readSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { Db } from "@mediarr/database";
import {
  ImportExecutor,
  planArchiveExtraction,
  planZipArchive,
  planImport,
  readZipArchiveEntryBounded,
  verifyZipArchiveEntries,
  type ArchiveEntryDescriptor,
  type ExternalArchiveTool,
  type Recycler,
  type UnpackBudget,
} from "@mediarr/storage";
import { parseComicInfo, serializeComicInfo, type ComicInfo } from "./comicinfo.js";

/**
 * Comic archive handling (CBZ/CBR) + ComicInfo.xml + safe, non-destructive conversion. CBZ is a
 * zip (handled natively). CBR is a RAR: Mediarr does NOT bundle RAR code (licensing) — it delegates
 * extraction to an EXTERNAL `unrar`/`7z` tool via a small injectable interface, and degrades
 * gracefully (a clear result, never a crash) when none is configured.
 *
 * Every transformation is dry-runnable and NON-DESTRUCTIVE to the original: a new archive is built
 * + integrity-validated in staging first, and only a validated result is placed — through the File
 * Operation Journal (planImport + ImportExecutor) — after which the original is soft-deleted via
 * the RecycleBin (reversible), never hard-deleted.
 */

const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif"]);
const COMICINFO = "ComicInfo.xml";
const COMICINFO_MAX_BYTES = 2 * 1024 ** 2;
const COMIC_ARCHIVE_BUDGET: Readonly<UnpackBudget> = Object.freeze({
  maxArchives: 1,
  maxEntries: 5_000,
  maxTotalUncompressedBytes: 4 * 1024 ** 3,
  maxEntryUncompressedBytes: 128 * 1024 ** 2,
  maxCompressionRatio: 200,
  maxRecursionDepth: 0,
  compressionRatioFloorBytes: 64 * 1024,
});
const COMIC_REWRITE_BUDGET: Readonly<UnpackBudget> = Object.freeze({
  ...COMIC_ARCHIVE_BUDGET,
  maxTotalUncompressedBytes: 512 * 1024 ** 2,
});

export type ArchiveFormat = "cbz" | "cbr" | "unknown";

/** Detects archive format by magic bytes (not extension). */
export function detectArchiveFormat(filePath: string): ArchiveFormat {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(8);
    readSync(fd, buf, 0, 8, 0);
    if (buf[0] === 0x50 && buf[1] === 0x4b) return "cbz"; // "PK" zip
    // RAR: "Rar!\x1a\x07\x00" (v4) or "Rar!\x1a\x07\x01\x00" (v5)
    if (buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) return "cbr";
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** External RAR extractor abstraction (so CBR support needs no bundled RAR code). */
export type RarExtractor = ExternalArchiveTool;

export interface ArchiveIntegrity {
  ok: boolean;
  inspected: boolean;
  format: ArchiveFormat;
  imageCount: number;
  hasComicInfo: boolean;
  issues: string[];
}

/**
 * Validates archive integrity: the archive opens, entry names are safe (no zip-slip), and it holds
 * at least one image. CBR validation requires the external extractor (else `ok:false` with a clear
 * reason — the archive is not condemned, just unverifiable without a tool).
 */
export async function validateArchive(
  filePath: string,
  rar?: RarExtractor
): Promise<ArchiveIntegrity> {
  const format = detectArchiveFormat(filePath);
  const issues: string[] = [];
  if (format === "cbz") {
    try {
      return await withArchiveSnapshot(filePath, COMIC_ARCHIVE_BUDGET, async (snapshot) => {
        const plan = await planZipArchive(snapshot, COMIC_ARCHIVE_BUDGET);
        const images = plan.entries.filter(
          (entry) => entry.kind === "file" && IMAGE_EXT.has(path.extname(entry.path).toLowerCase())
        );
        const imageCount = images.length;
        const hasComicInfo = plan.entries.some(
          (entry) =>
            entry.kind === "file" &&
            path.basename(entry.path).toLowerCase() === COMICINFO.toLowerCase()
        );
        await verifyZipArchiveEntries(snapshot, plan, (entryPath) =>
          IMAGE_EXT.has(path.extname(entryPath).toLowerCase())
        );
        if (imageCount === 0) issues.push("no image pages found");
        return {
          ok: issues.length === 0,
          inspected: true,
          format,
          imageCount,
          hasComicInfo,
          issues,
        };
      });
    } catch (err) {
      return {
        ok: false,
        inspected: false,
        format,
        imageCount: 0,
        hasComicInfo: false,
        issues: [`cannot open cbz: ${(err as Error).message}`],
      };
    }
  }
  if (format === "cbr") {
    if (!rar || !(await rar.available())) {
      return {
        ok: false,
        inspected: false,
        format,
        imageCount: 0,
        hasComicInfo: false,
        issues: ["cbr requires an external unrar/7z/bsdtar tool (not available)"],
      };
    }
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-cbr-"));
    try {
      const files = await extractGuardedRar(filePath, dir, rar, COMIC_ARCHIVE_BUDGET);
      const images = files.filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase()));
      const hasComicInfo = files.some(
        (f) => path.basename(f).toLowerCase() === COMICINFO.toLowerCase()
      );
      if (images.length === 0) issues.push("no image pages found");
      return {
        ok: issues.length === 0,
        inspected: true,
        format,
        imageCount: images.length,
        hasComicInfo,
        issues,
      };
    } catch (err) {
      return {
        ok: false,
        inspected: false,
        format,
        imageCount: 0,
        hasComicInfo: false,
        issues: [`cannot extract cbr: ${(err as Error).message}`],
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return {
    ok: false,
    inspected: false,
    format,
    imageCount: 0,
    hasComicInfo: false,
    issues: ["unknown archive format"],
  };
}

/** Reads + parses ComicInfo.xml from an archive (native CBZ; CBR via the extractor). Null if absent. */
/** Literal maker labels only: do not split people's names or infer that an artist is a penciller. */
export function parseComicCreatorLabels(xml: string): {
  state: "known" | "empty" | "unreadable";
  labels: { role: "writer" | "penciller"; label: string }[];
} {
  const empty = { state: "unreadable" as const, labels: [] };
  if (
    Buffer.byteLength(xml) > 256 * 1024 ||
    /<!DOCTYPE|<!ENTITY/i.test(xml) ||
    XMLValidator.validate(xml) !== true
  )
    return empty;
  try {
    const doc = new XMLParser({
      ignoreAttributes: true,
      ignoreDeclaration: true,
      parseTagValue: false,
      trimValues: false,
      processEntities: true,
    }).parse(xml) as { ComicInfo?: unknown };
    const root = doc.ComicInfo;
    if (!root || typeof root !== "object" || Array.isArray(root)) return empty;
    const labels: { role: "writer" | "penciller"; label: string }[] = [];
    for (const [field, role] of [
      ["Writer", "writer"],
      ["Penciller", "penciller"],
    ] as const) {
      const value = (root as Record<string, unknown>)[field];
      if (value === undefined || value === "") continue;
      if (typeof value !== "string") return empty;
      const label = value.trim();
      if (!label) continue;
      if (label.length > 256 || /[\u0000-\u001f\u007f]/.test(label)) return empty;
      labels.push({ role, label });
    }
    return { state: labels.length ? "known" : "empty", labels };
  } catch {
    return empty;
  }
}
/** Bounded selected CBZ observation. Duplicate metadata entries/elements are unknown, never first-wins. */
export async function readComicCreatorLabels(
  file: string,
  signal?: AbortSignal
): Promise<{
  state: "known" | "empty" | "unreadable" | "unsupported";
  labels: { role: "writer" | "penciller"; label: string }[];
}> {
  signal?.throwIfAborted();
  if (detectArchiveFormat(file) !== "cbz") return { state: "unsupported", labels: [] };
  return withArchiveSnapshot<Awaited<ReturnType<typeof readComicCreatorLabels>>>(
    file,
    COMIC_ARCHIVE_BUDGET,
    async (snapshot) => {
      signal?.throwIfAborted();
      const plan = await planZipArchive(snapshot, COMIC_ARCHIVE_BUDGET);
      const entries = plan.entries.filter(
        (entry) =>
          entry.kind === "file" && path.basename(entry.path).toLowerCase() === "comicinfo.xml"
      );
      if (entries.length > 1) return { state: "unreadable", labels: [] };
      if (!entries.length) return { state: "empty", labels: [] };
      const data = await readZipArchiveEntryBounded(
        snapshot,
        plan,
        (entry) => entry === entries[0]!.path,
        256 * 1024,
        signal
      );
      signal?.throwIfAborted();
      return data
        ? parseComicCreatorLabels(data.toString("utf8"))
        : { state: "unreadable", labels: [] };
    },
    signal
  );
}

export async function readComicInfo(
  filePath: string,
  rar?: RarExtractor
): Promise<ComicInfo | null> {
  const format = detectArchiveFormat(filePath);
  if (format === "cbz") {
    return withArchiveSnapshot(filePath, COMIC_ARCHIVE_BUDGET, async (snapshot) => {
      const plan = await planZipArchive(snapshot, COMIC_ARCHIVE_BUDGET);
      const data = await readZipArchiveEntryBounded(
        snapshot,
        plan,
        (entryPath) => path.basename(entryPath).toLowerCase() === COMICINFO.toLowerCase(),
        COMICINFO_MAX_BYTES
      );
      return data ? parseComicInfo(data.toString("utf8")) : null;
    });
  }
  if (format === "cbr") {
    if (!rar || !(await rar.available())) return null;
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-cbr-"));
    try {
      const files = await extractGuardedRar(filePath, dir, rar, COMIC_ARCHIVE_BUDGET);
      const ci = files.find((f) => path.basename(f).toLowerCase() === COMICINFO.toLowerCase());
      if (ci && (await stat(ci)).size > COMICINFO_MAX_BYTES)
        throw new Error("ComicInfo.xml exceeds the metadata byte budget");
      return ci ? parseComicInfo(await readFile(ci, "utf8")) : null;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return null;
}

export interface ConversionPlan {
  sourcePath: string;
  sourceFormat: ArchiveFormat;
  willConvert: boolean;
  targetPath: string;
  requiresExternalTool: boolean;
  reason?: string;
}

/** Dry-run: describes what a CBR→CBZ conversion WOULD do, touching nothing. */
export function planCbrToCbz(sourcePath: string, targetPath?: string): ConversionPlan {
  const sourceFormat = detectArchiveFormat(sourcePath);
  const target = targetPath ?? sourcePath.replace(/\.(cbr|rar)$/i, ".cbz");
  if (sourceFormat === "cbz") {
    return {
      sourcePath,
      sourceFormat,
      willConvert: false,
      targetPath: sourcePath,
      requiresExternalTool: false,
      reason: "already a cbz",
    };
  }
  if (sourceFormat !== "cbr") {
    return {
      sourcePath,
      sourceFormat,
      willConvert: false,
      targetPath: target,
      requiresExternalTool: false,
      reason: "not a cbr",
    };
  }
  return {
    sourcePath,
    sourceFormat,
    willConvert: true,
    targetPath: target,
    requiresExternalTool: true,
  };
}

export interface ConversionResult {
  ok: boolean;
  /** validated staged .cbz ready to be placed through the journal; absent on failure/no-op */
  stagedPath?: string;
  imageCount: number;
  hadComicInfo: boolean;
  reason?: string;
}

/**
 * Builds a validated .cbz from a .cbr in STAGING — the original is never touched. Returns the
 * staged path for the caller to place via the journal. On any failure the staged output is removed
 * and the original is left intact (fail closed). No-op (ok:false, reason) for a non-cbr input.
 */
export async function convertCbrToCbz(
  sourcePath: string,
  opts: { rar: RarExtractor; stageDir?: string }
): Promise<ConversionResult> {
  const plan = planCbrToCbz(sourcePath);
  if (!plan.willConvert)
    return {
      ok: false,
      imageCount: 0,
      hadComicInfo: false,
      reason: plan.reason ?? "not convertible",
    };
  if (!(await opts.rar.available())) {
    return {
      ok: false,
      imageCount: 0,
      hadComicInfo: false,
      reason: "external unrar/7z tool not available",
    };
  }

  const workDir = await mkdtemp(path.join(opts.stageDir ?? tmpdir(), "mediarr-conv-"));
  const extractDir = path.join(workDir, "x");
  const stagedPath = path.join(workDir, path.basename(plan.targetPath));
  try {
    const files = await extractGuardedRar(sourcePath, extractDir, opts.rar, COMIC_REWRITE_BUDGET);
    const images = files.filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase())).sort();
    if (images.length === 0)
      return { ok: false, imageCount: 0, hadComicInfo: false, reason: "no image pages in source" };
    const comicInfo = files.find((f) => path.basename(f).toLowerCase() === COMICINFO.toLowerCase());

    const zip = new AdmZip();
    for (const img of images) zip.addLocalFile(img);
    if (comicInfo) {
      if ((await stat(comicInfo)).size > COMICINFO_MAX_BYTES)
        throw new Error("ComicInfo.xml exceeds the metadata byte budget");
      zip.addFile(COMICINFO, await readFile(comicInfo));
    }
    zip.writeZip(stagedPath);

    // validate the staged output BEFORE the caller places it (integrity gate)
    const check = await validateArchive(stagedPath);
    if (!check.ok || check.imageCount !== images.length) {
      await rm(stagedPath, { force: true });
      return {
        ok: false,
        imageCount: 0,
        hadComicInfo: false,
        reason: `staged cbz failed validation: ${check.issues.join("; ")}`,
      };
    }
    return { ok: true, stagedPath, imageCount: images.length, hadComicInfo: Boolean(comicInfo) };
  } catch (err) {
    await rm(stagedPath, { force: true });
    return { ok: false, imageCount: 0, hadComicInfo: false, reason: (err as Error).message };
  }
  // NOTE: workDir intentionally retained until placement; caller/finalize cleans it.
}

/**
 * Non-destructively updates ComicInfo.xml inside a CBZ: builds a NEW cbz in staging with the merged
 * metadata, validates it, and returns the staged path (place it via the journal). The original is
 * untouched. Unknown ComicInfo fields are preserved.
 */
export async function stageComicInfoUpdate(
  cbzPath: string,
  patch: Partial<ComicInfo>,
  opts: { stageDir?: string } = {}
): Promise<ConversionResult> {
  if (detectArchiveFormat(cbzPath) !== "cbz") {
    return {
      ok: false,
      imageCount: 0,
      hadComicInfo: false,
      reason: "ComicInfo write-back requires a cbz (convert cbr first)",
    };
  }
  const workDir = await mkdtemp(path.join(opts.stageDir ?? tmpdir(), "mediarr-ci-"));
  const stagedPath = path.join(workDir, path.basename(cbzPath));
  const sourceSnapshot = path.join(workDir, ".source.cbz");
  try {
    await snapshotArchiveSource(
      cbzPath,
      sourceSnapshot,
      COMIC_REWRITE_BUDGET.maxTotalUncompressedBytes + 64 * 1024 ** 2
    );
    const approved = await planZipArchive(sourceSnapshot, COMIC_REWRITE_BUDGET);
    await verifyZipArchiveEntries(sourceSnapshot, approved, () => true);
    const src = new AdmZip(sourceSnapshot);
    const entries = src.getEntries();
    const reopened = assertArchivePlan(describeZipEntries(entries), COMIC_REWRITE_BUDGET);
    // Compare the validated plans directly, without two full archive serializations.
    if (
      reopened.entries.length !== approved.entries.length ||
      reopened.entries.some((entry, i) => {
        const expected = approved.entries[i]!;
        return entry.index !== expected.index || entry.path !== expected.path ||
          entry.kind !== expected.kind || entry.uncompressedBytes !== expected.uncompressedBytes ||
          entry.segments.length !== expected.segments.length ||
          entry.segments.some((part, j) => part !== expected.segments[j]);
      })
    )
      throw new Error("comic archive changed after inspection");
    const existing = entries.find(
      (e) => path.basename(e.entryName).toLowerCase() === COMICINFO.toLowerCase()
    );
    if (existing && existing.header.size > COMICINFO_MAX_BYTES)
      throw new Error("ComicInfo.xml exceeds the metadata byte budget");
    const merged: ComicInfo = {
      ...(existing ? parseComicInfo(existing.getData().toString("utf8")) : {}),
      ...patch,
    };
    const out = new AdmZip();
    let imageCount = 0;
    for (const e of entries) {
      if (e.isDirectory) continue;
      if (path.basename(e.entryName).toLowerCase() === COMICINFO.toLowerCase()) continue; // replaced below
      out.addFile(e.entryName, e.getData());
      if (IMAGE_EXT.has(path.extname(e.entryName).toLowerCase())) imageCount++;
    }
    const serialized = Buffer.from(serializeComicInfo(merged), "utf8");
    if (serialized.length > COMICINFO_MAX_BYTES)
      throw new Error("updated ComicInfo.xml exceeds the metadata byte budget");
    out.addFile(COMICINFO, serialized);
    out.writeZip(stagedPath);
    const check = await validateArchive(stagedPath);
    if (!check.ok || !check.hasComicInfo) {
      await rm(stagedPath, { force: true });
      return {
        ok: false,
        imageCount: 0,
        hadComicInfo: false,
        reason: `staged cbz failed validation: ${check.issues.join("; ")}`,
      };
    }
    return { ok: true, stagedPath, imageCount, hadComicInfo: true };
  } catch (err) {
    await rm(stagedPath, { force: true });
    return { ok: false, imageCount: 0, hadComicInfo: false, reason: (err as Error).message };
  } finally {
    await rm(sourceSnapshot, { force: true });
  }
}

/**
 * Places a validated staged archive at its final path THROUGH THE FILE OPERATION JOURNAL, then
 * (optionally) soft-deletes the original via the RecycleBin. This is where the transformation
 * becomes durable — nothing before this touched the original. Returns the final path.
 */
export async function finalizeArchive(
  db: Db,
  opts: {
    stagedPath: string;
    targetPath: string;
    originalPath?: string;
    recycleBin?: Recycler;
    recycleReason?: string;
    authorizeWrite?: () => Promise<EffectCapability | null>;
  }
): Promise<{ placed: boolean; targetPath: string; recycledOriginal: boolean }> {
  const plan = await planImport({
    authorizeProbe: opts.authorizeWrite ?? (async () => null),
    files: [{ sourcePath: opts.stagedPath, targetPath: opts.targetPath, role: "media" }],
    policy: { preferHardlink: false, allowReflink: false, allowMove: true }, // move the staged file into place
    preserveSource: false,
  });
  const executor = new ImportExecutor(db, {
    authorizeWrite: opts.authorizeWrite ?? (async () => null),
  });
  await executor.createPlan(plan);
  const report = await executor.execute(plan.id);
  if (report.status !== "completed") {
    return { placed: false, targetPath: opts.targetPath, recycledOriginal: false };
  }
  // clean the staging work dir
  await rm(path.dirname(opts.stagedPath), { recursive: true, force: true }).catch(() => undefined);
  let recycledOriginal = false;
  if (
    opts.originalPath &&
    opts.recycleBin &&
    path.resolve(opts.originalPath) !== path.resolve(opts.targetPath)
  ) {
    await opts.recycleBin.recycleFile(
      opts.originalPath,
      opts.recycleReason ?? "comic archive converted"
    );
    recycledOriginal = true;
  }
  return { placed: true, targetPath: opts.targetPath, recycledOriginal };
}

// -- helpers -----------------------------------------------------------------

function describeZipEntries(entries: ReturnType<AdmZip["getEntries"]>): ArchiveEntryDescriptor[] {
  return entries.map((entry) => ({
    path: entry.entryName,
    uncompressedSize: entry.header.size,
    compressedSize: entry.header.compressedSize,
    kind: entry.isDirectory ? "directory" : "file",
  }));
}

function assertArchivePlan(
  entries: readonly ArchiveEntryDescriptor[],
  budget: Readonly<UnpackBudget>
) {
  const result = planArchiveExtraction(entries, budget);
  if (!result.ok) {
    throw new Error(`unsafe comic archive (${result.rejection.code}): ${result.rejection.message}`);
  }
  return result.plan;
}

async function withArchiveSnapshot<T>(
  sourcePath: string,
  budget: Readonly<UnpackBudget>,
  use: (snapshotPath: string) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const snapshotDir = await mkdtemp(path.join(tmpdir(), "mediarr-comic-source-"));
  const snapshotPath = path.join(snapshotDir, "source.cbz");
  try {
    await snapshotArchiveSource(
      sourcePath,
      snapshotPath,
      budget.maxTotalUncompressedBytes + 64 * 1024 ** 2,
      signal
    );
    return await use(snapshotPath);
  } finally {
    await rm(snapshotDir, { recursive: true, force: true });
  }
}

async function extractGuardedRar(
  archivePath: string,
  destinationDir: string,
  rar: RarExtractor,
  budget: Readonly<UnpackBudget>
): Promise<string[]> {
  const snapshotDir = await mkdtemp(path.join(path.dirname(destinationDir), "mediarr-cbr-source-"));
  const snapshot = path.join(snapshotDir, "source.cbr");
  try {
    await snapshotArchiveSource(
      archivePath,
      snapshot,
      budget.maxTotalUncompressedBytes + 64 * 1024 ** 2
    );
    const descriptors = await rar.inspect(snapshot);
    const plan = assertArchivePlan(descriptors, budget);
    const compressedSize = (await stat(snapshot)).size;
    if (
      compressedSize >= budget.compressionRatioFloorBytes &&
      plan.totalUncompressedBytes / compressedSize > budget.maxCompressionRatio
    ) {
      throw new Error(
        "unsafe comic archive (BUDGET_COMPRESSION_RATIO): aggregate compression ratio exceeds budget"
      );
    }

    await rar.extract(snapshot, destinationDir, undefined, plan.totalUncompressedBytes);
    const manifest = await walkOutputManifest(destinationDir);
    const expectedFiles = new Map(
      plan.entries
        .filter((entry) => entry.kind === "file")
        .map((entry) => [entry.path.toLocaleLowerCase("en-US"), entry.uncompressedBytes])
    );
    const allowedDirectories = new Set<string>();
    for (const entry of plan.entries) {
      const segments = entry.path.split("/");
      const end = entry.kind === "directory" ? segments.length : segments.length - 1;
      for (let count = 1; count <= end; count++) {
        allowedDirectories.add(segments.slice(0, count).join("/").toLocaleLowerCase("en-US"));
      }
    }
    if (manifest.files.length !== expectedFiles.size)
      throw new Error("external extractor produced an unexpected file set");
    for (const directory of manifest.directories) {
      const relative = path
        .relative(destinationDir, directory)
        .split(path.sep)
        .join("/")
        .toLocaleLowerCase("en-US");
      if (!allowedDirectories.has(relative))
        throw new Error(`external extractor produced an undeclared directory: ${relative}`);
    }
    for (const file of manifest.files) {
      const relative = path.relative(destinationDir, file).split(path.sep).join("/");
      const wanted = expectedFiles.get(relative.toLocaleLowerCase("en-US"));
      const actual = await lstat(file);
      if (!actual.isFile() || actual.isSymbolicLink() || wanted == null || actual.size !== wanted) {
        throw new Error(
          `external extractor produced an unsafe or size-mismatched file: ${relative}`
        );
      }
    }
    return manifest.files;
  } finally {
    await rm(snapshotDir, { recursive: true, force: true });
  }
}

async function walkOutputManifest(
  dir: string
): Promise<{ files: string[]; directories: string[] }> {
  const files: string[] = [];
  const directories: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) throw new Error(`external extractor produced a symlink: ${full}`);
    if (e.isDirectory()) {
      directories.push(full);
      const nested = await walkOutputManifest(full);
      files.push(...nested.files);
      directories.push(...nested.directories);
    } else if (e.isFile()) files.push(full);
    else throw new Error(`external extractor produced a non-regular entry: ${full}`);
  }
  return { files, directories };
}

async function snapshotArchiveSource(
  sourcePath: string,
  targetPath: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<void> {
  const pathBefore = await lstat(sourcePath, { bigint: true });
  if (!pathBefore.isFile() || pathBefore.size > BigInt(maxBytes)) {
    throw new Error(
      "comic archive source is not a regular file or exceeds the compressed-input budget"
    );
  }
  const source = await open(sourcePath, "r");
  let target: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const openedBefore = await source.stat({ bigint: true });
    if (
      !openedBefore.isFile() ||
      openedBefore.dev !== pathBefore.dev ||
      openedBefore.ino !== pathBefore.ino ||
      openedBefore.size !== pathBefore.size ||
      openedBefore.mtimeNs !== pathBefore.mtimeNs ||
      openedBefore.ctimeNs !== pathBefore.ctimeNs
    )
      throw new Error("comic archive changed before snapshot");
    target = await open(targetPath, "wx", 0o600);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    while (position < Number(openedBefore.size)) {
      signal?.throwIfAborted();
      const { bytesRead } = await source.read(
        buffer,
        0,
        Math.min(buffer.length, Number(openedBefore.size) - position),
        position
      );
      if (bytesRead === 0) throw new Error("comic archive ended during snapshot");
      await target.write(buffer, 0, bytesRead, position);
      position += bytesRead;
      if (position > maxBytes) throw new Error("comic archive exceeds the compressed-input budget");
    }
    await target.sync();
    const openedAfter = await source.stat({ bigint: true });
    const pathAfter = await lstat(sourcePath, { bigint: true });
    if (
      openedAfter.dev !== openedBefore.dev ||
      openedAfter.ino !== openedBefore.ino ||
      openedAfter.size !== openedBefore.size ||
      openedAfter.mtimeNs !== openedBefore.mtimeNs ||
      openedAfter.ctimeNs !== openedBefore.ctimeNs ||
      pathAfter.dev !== openedBefore.dev ||
      pathAfter.ino !== openedBefore.ino ||
      pathAfter.size !== openedBefore.size
    )
      throw new Error("comic archive changed during snapshot");
  } catch (error) {
    await target?.close();
    target = undefined;
    await rm(targetPath, { force: true });
    throw error;
  } finally {
    await target?.close();
    await source.close();
  }
}

/** Content hash (used by tests to assert an original was not mutated). */
export async function fileHash(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Convenience: is a file byte-identical to a prior hash? */
export async function unchanged(filePath: string, priorHash: string): Promise<boolean> {
  await stat(filePath); // throws if missing
  return (await fileHash(filePath)) === priorHash;
}
