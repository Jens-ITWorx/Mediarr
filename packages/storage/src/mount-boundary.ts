import fs from "node:fs";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

/** Ephemeral placement observation, never an ownership or source-retirement grant. */
export interface MountContext {
  key: string;
  deviceId: string;
  inode: string;
}

/** Resolve the actual opened Linux VFS mount, including stacked and bind mounts. */
export async function observeMountContext(
  filePath: string,
  kind: "file" | "dir",
  expected?: { deviceId: string; inode: string }
): Promise<MountContext | null> {
  if (process.platform !== "linux") return null;
  let handle: FileHandle | undefined;
  try {
    handle = await fsp.open(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK |
        (kind === "dir" ? fs.constants.O_DIRECTORY : 0)
    );
    const opened = await handle.stat({ bigint: true });
    if (!(kind === "dir" ? opened.isDirectory() : opened.isFile())) return null;
    const deviceId = String(opened.dev), inode = String(opened.ino);
    if (expected && (deviceId !== expected.deviceId || inode !== expected.inode)) return null;
    const namespace = await fsp.stat("/proc/self/ns/mnt", { bigint: true });
    const info = await fsp.readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
    if (info.length > 16_384) return null;
    const matches = [...info.matchAll(/^mnt_id:\s*([0-9]+)\s*$/gm)];
    if (matches.length !== 1) return null;
    const current = await fsp.lstat(filePath, { bigint: true });
    if (current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino)
      return null;
    return { key: `${namespace.dev}:${namespace.ino}:${matches[0]![1]}`, deviceId, inode };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

export async function directPlacementMountsMatch(
  sourcePath: string,
  targetDirectory: string,
  source?: { deviceId: string; inode: string }
): Promise<boolean> {
  // Other platforms retain their existing device and kernel no-replace contracts.
  if (process.platform !== "linux") return true;
  const [from, to] = await Promise.all([
    observeMountContext(sourcePath, "file", source),
    observeMountContext(targetDirectory, "dir"),
  ]);
  return from !== null && to !== null && from.key === to.key;
}
