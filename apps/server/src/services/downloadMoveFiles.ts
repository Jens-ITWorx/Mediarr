import path from "node:path";
import { lstat, opendir } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  capturePlacementIdentity,
  isWithin,
  type PathMapping,
  type RegisteredRoot,
} from "@mediarr/storage";
import type { ClientJobFile } from "@mediarr/download-clients";
import {
  DownloadMoveTargetError,
  captureDownloadMoveSourceDirectory,
  type DownloadMoveTargetWitness,
} from "./downloadMoveTarget.js";
const MAX_FILES = 5000,
  MAX_SEGMENTS = 20000;
function fail(
  reason: "files-incomplete" | "destination-occupied" | "source-in-use" | "target-changed"
): never {
  throw new DownloadMoveTargetError(reason);
}
const key = (value: string) =>
  process.platform === "win32"
    ? path.resolve(value).normalize("NFC").toLowerCase()
    : path.resolve(value);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** All paths come from the client's complete file-list protocol, never a displayed filename guess.
 * Total native payload bytes and contiguous unique indexes cross-check omitted/partial responses. */
export async function captureDownloadMoveFiles(input: {
  files: readonly ClientJobFile[];
  totalSizeBytes: number | null;
  sourceSavePath: string | null;
  sourceContentPath: string | null;
  target: DownloadMoveTargetWitness;
  roots: readonly RegisteredRoot[];
  mappings: readonly PathMapping[];
  protectedPaths?: readonly string[];
  immediate: boolean;
  signal?: AbortSignal;
}) {
  const files = [...input.files].sort((a, b) => a.index - b.index);
  if (
    !files.length ||
    files.length > MAX_FILES ||
    input.totalSizeBytes === null ||
    !Number.isSafeInteger(input.totalSizeBytes) ||
    input.totalSizeBytes < 0
  )
    fail("files-incomplete");
  let bytes = 0,
    segments = 0;
  const names = new Set<string>();
  const entries = files.map((file, index) => {
    input.signal?.throwIfAborted();
    const normalized = file.path.replace(/\\/g, "/"),
      parts = normalized.split("/");
    if (
      file.index !== index ||
      !normalized ||
      normalized.length > 2048 ||
      normalized.startsWith("/") ||
      /^[A-Za-z]:/.test(normalized) ||
      /[\u0000-\u001f\u007f]/.test(normalized) ||
      parts.some((part) => !part || part === "." || part === ".." || part.startsWith(".mediarr")) ||
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      !Number.isFinite(file.progress) ||
      file.progress < 0 ||
      file.progress > 1 ||
      (input.immediate && file.progress !== 1)
    )
      fail("files-incomplete");
    const folded = normalized.normalize("NFC").toLowerCase();
    if (names.has(folded)) fail("files-incomplete");
    names.add(folded);
    bytes += file.sizeBytes;
    segments += parts.length;
    if (!Number.isSafeInteger(bytes) || segments > MAX_SEGMENTS) fail("files-incomplete");
    return { index, path: normalized, sizeBytes: file.sizeBytes, parts };
  });
  if (bytes !== input.totalSizeBytes) fail("files-incomplete");
  const sourceIdentities: unknown[] = [],
    directories = new Map<string, unknown>(),
    sourcePaths: string[] = [];
  const parentEvidence = async (folder: string) => {
    if (directories.has(key(folder))) return;
    for (const witness of await captureDownloadMoveSourceDirectory(
      input.roots,
      folder,
      input.protectedPaths ?? []
    ))
      directories.set(key(witness.path), witness);
  };
  for (const file of entries) {
    input.signal?.throwIfAborted();
    const target = path.resolve(input.target.localPath, ...file.parts);
    if (!isWithin(input.target.localPath, target)) fail("target-changed");
    let parent = input.target.localPath;
    for (const part of file.parts.slice(0, -1)) {
      parent = path.join(parent, part);
      const stat = await lstat(parent, { bigint: true }).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (!stat) break;
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail("target-changed");
      await parentEvidence(parent);
    }
    const existing = await lstat(target).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (existing) fail("destination-occupied");
    if (input.immediate) {
      if (!input.sourceSavePath || !input.sourceContentPath) fail("files-incomplete");
      const source = path.resolve(input.sourceSavePath, ...file.parts);
      if (!isWithin(input.sourceSavePath, source) || !isWithin(input.sourceContentPath, source))
        fail("files-incomplete");
      await parentEvidence(path.dirname(source));
      const identity = await capturePlacementIdentity(source).catch(() => null);
      if (!identity || identity.sizeBytes !== file.sizeBytes) fail("files-incomplete");
      sourceIdentities.push({ path: source, identity });
      sourcePaths.push(source);
    }
  }
  if (input.immediate) {
    const expected = new Set(sourcePaths.map(key)),
      content = input.sourceContentPath!,
      stat = await lstat(content).catch(() => null);
    if (!stat || stat.isSymbolicLink()) fail("source-in-use");
    if (stat.isDirectory()) {
      const expectedDirectories = new Set<string>();
      for (const file of sourcePaths) {
        let parent = path.dirname(file);
        while (isWithin(content, parent)) {
          expectedDirectories.add(key(parent));
          if (key(parent) === key(content)) break;
          parent = path.dirname(parent);
        }
      }
      const pending = [content];
      let count = 0;
      while (pending.length) {
        input.signal?.throwIfAborted();
        const folder = pending.pop()!,
          stream = await opendir(folder);
        for await (const entry of stream) {
          if (++count > MAX_SEGMENTS) fail("source-in-use");
          const absolute = path.join(folder, entry.name),
            folded = key(absolute);
          if (entry.isSymbolicLink()) fail("source-in-use");
          if (entry.isDirectory()) {
            if (!expectedDirectories.has(folded)) fail("source-in-use");
            pending.push(absolute);
          } else if (!entry.isFile() || !expected.has(folded)) fail("source-in-use");
        }
      }
    } else if (!stat.isFile() || sourcePaths.length !== 1 || key(content) !== key(sourcePaths[0]!))
      fail("source-in-use");
  }
  const evidence = {
    files: entries.map(({ index, path, sizeBytes }) => ({ index, path, sizeBytes })),
    directories: [...directories.values()],
    sourceIdentities,
  };
  if (Buffer.byteLength(JSON.stringify(evidence)) > 16 * 1024 * 1024) fail("files-incomplete");
  return { digest: digest(evidence), sourcePaths, fileCount: files.length, totalSizeBytes: bytes };
}
