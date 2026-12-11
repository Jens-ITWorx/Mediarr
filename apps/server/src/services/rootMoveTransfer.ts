import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import {
  existingAncestor,
  directPlacementMountsMatch,
  freeBytes,
  observeCapacityScope,
  reviewedRelocationSupport,
} from "@mediarr/storage";
import type { RenamePreviewResult } from "./renamePreview.js";
import type { RootMoveTransfer } from "@mediarr/contracts/list-responses";
export type { RootMoveTransfer } from "@mediarr/contracts/list-responses";

/** Read-only impact estimate. Admission and execution obtain fresh evidence independently. */
export async function observeRootMoveTransfer(
  preview: RenamePreviewResult
): Promise<RootMoveTransfer> {
  const unknown: RootMoveTransfer = {
    mode: "unknown",
    requiredBytes: null,
    availableBytes: null,
    supported: false,
    reason: "observation-unavailable",
  };
  if (preview.truncated) return { ...unknown, reason: "incomplete-preview" };
  const files = preview.rows
    .filter((row) => row.status === "ready" && row.proposedPath)
    .flatMap((row) => [
      { sourcePath: row.currentPath, targetPath: row.proposedPath! },
      ...row.companions
        .filter((file) => file.status === "ready" && file.proposedPath)
        .map((file) => ({ sourcePath: file.currentPath, targetPath: file.proposedPath! })),
    ]);
  const copies: typeof files = [];
  const volumes = new Map<string, { directory: string; required: number }>();
  try {
    for (const file of files) {
      const directory = await existingAncestor(path.dirname(file.targetPath));
      const [source, target] = await Promise.all([lstat(file.sourcePath, { bigint: true }), stat(directory, { bigint: true })]);
      const sizeBytes = Number(source.size);
      if (!source.isFile() || !target.isDirectory() || !Number.isSafeInteger(sizeBytes))
        return unknown;
      if (source.dev === target.dev && await directPlacementMountsMatch(file.sourcePath, directory,
        { deviceId: String(source.dev), inode: String(source.ino) })) continue;
      copies.push(file);
      const bucket = volumes.get(String(target.dev)) ?? { directory, required: 0 };
      bucket.required += sizeBytes;
      if (!Number.isSafeInteger(bucket.required)) return unknown;
      volumes.set(String(target.dev), bucket);
    }
    if (!copies.length)
      return {
        mode: "rename",
        requiredBytes: 0,
        availableBytes: null,
        supported: true,
        reason: null,
      };
    const requiredBytes = [...volumes.values()].reduce(
      (total, volume) => total + volume.required,
      0
    );
    if (!Number.isSafeInteger(requiredBytes)) return unknown;
    if (process.platform !== "linux")
      return {
        mode: "copy",
        requiredBytes,
        availableBytes: null,
        supported: false,
        reason: "linux-required",
      };
    if (await reviewedRelocationSupport(copies))
      return {
        mode: "copy",
        requiredBytes,
        availableBytes: null,
        supported: false,
        reason: "unsupported-filesystem",
      };
    // Multiple target volumes cannot be represented by a misleading pooled sum.
    const only = volumes.size === 1 ? [...volumes.values()][0]! : null;
    const availableBytes =
      only && (await observeCapacityScope(only.directory)) === "filesystem"
        ? await freeBytes(only.directory)
        : null;
    return { mode: "copy", requiredBytes, availableBytes, supported: true, reason: null };
  } catch {
    return unknown;
  }
}
