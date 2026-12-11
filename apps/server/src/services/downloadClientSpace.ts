import { statfs } from "node:fs/promises";
import { importPathMappings } from "./clientPathValidation.js";

/**
 * OP054 — free space of each download client's download folder. No adapter reports disk space
 * through its API today, so Mediarr measures the folder as IT sees it: the local side of the
 * client's path mappings (or the blackhole/Real-Debrid folder). A client without a local view of
 * its folder reports "unknown" instead of a guess. Read-only (statfs with a timeout).
 */
export const LOW_SPACE_RATIO = 0.1;
export const LOW_SPACE_MIN_BYTES = 20 * 1024 ** 3;
const MAX_FOLDERS = 8;
const STATFS_TIMEOUT_MS = 3000;

export type DownloadSpaceState = "ok" | "low" | "unknown";

export interface DownloadFolderSpace {
  path: string;
  freeBytes: number | null;
  totalBytes: number | null;
  state: DownloadSpaceState;
}

/** Pure: "almost full" below 10% of the filesystem or below 20 GiB, whichever is larger. */
export function downloadSpaceState(freeBytes: number | null, totalBytes: number | null): DownloadSpaceState {
  if (freeBytes === null || totalBytes === null || !(totalBytes > 0)) return "unknown";
  return freeBytes < Math.max(LOW_SPACE_MIN_BYTES, totalBytes * LOW_SPACE_RATIO) ? "low" : "ok";
}

type StatFs = (
  dir: string
) => Promise<{ bavail: number | bigint; blocks: number | bigint; bsize: number | bigint }>;

function withTimeout<T>(promise: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.catch(() => null).finally(() => clearTimeout(timer)),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), STATFS_TIMEOUT_MS);
    }),
  ]);
}

/** The local download folders of one client and their free space. */
export async function clientDownloadSpace(
  kind: string,
  settingsJson: string,
  fsStat: StatFs = (dir) => statfs(dir)
): Promise<DownloadFolderSpace[]> {
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(settingsJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      settings = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  const folders = [...new Set(importPathMappings(kind, settings).map((m) => m.localPrefix))].slice(0, MAX_FOLDERS);
  return Promise.all(
    folders.map(async (folder) => {
      const fs = await withTimeout(fsStat(folder));
      const total = fs ? Number(fs.blocks) * Number(fs.bsize) : NaN;
      const free = fs ? Number(fs.bavail) * Number(fs.bsize) : NaN;
      const known = Number.isFinite(total) && total > 0 && Number.isFinite(free);
      const freeBytes = known ? free : null;
      const totalBytes = known ? total : null;
      return { path: folder, freeBytes, totalBytes, state: downloadSpaceState(freeBytes, totalBytes) };
    })
  );
}
