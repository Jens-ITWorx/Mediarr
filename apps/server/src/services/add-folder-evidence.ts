import { lstat, opendir, realpath } from "node:fs/promises";
import path from "node:path";

// Keep in step with Workbench's video matcher policy. Enumeration is intentionally bounded.
const VIDEO = new Set([".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov"]);
const LIMIT = 500;
const MAX_DEPTH = 3;
export type FolderEvidence = {
  state: "empty" | "contains_video";
  totalObserved: number;
  truncated: boolean;
};
export async function inspectAddFolder(
  rootPath: string,
  relativeFolder: string
): Promise<
  | FolderEvidence
  | { state: "missing"; reason: "missing_folder" }
  | { state: "unknown"; reason: "unreadable" | "unsafe_root" | "incomplete" }
> {
  if (
    path.isAbsolute(relativeFolder) ||
    relativeFolder.split(/[\\/]/).some((part) => part === ".." || part === "")
  )
    return { state: "unknown", reason: "unsafe_root" };
  const root = path.resolve(rootPath),
    target = path.resolve(root, relativeFolder);
  if (target !== root && !target.startsWith(root + path.sep))
    return { state: "unknown", reason: "unsafe_root" };
  try {
    const realRoot = await realpath(root);
    let realTarget: string;
    try {
      realTarget = await realpath(target);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT")
        return { state: "missing", reason: "missing_folder" };
      throw cause;
    }
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep))
      return { state: "unknown", reason: "unsafe_root" };
    let cursor = realRoot;
    for (const part of relativeFolder.split(/[\\/]/)) {
      cursor = path.join(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink())
        return { state: "unknown", reason: "unsafe_root" };
    }
    const pending: { path: string; depth: number }[] = [{ path: realTarget, depth: 0 }];
    let observed = 0;
    let video = false;
    let incomplete = false;
    while (pending.length) {
      const current = pending.shift()!;
      const resolved = await realpath(current.path);
      if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep))
        return { state: "unknown", reason: "unsafe_root" };
      const directory = await opendir(current.path);
      for await (const entry of directory) {
        if (observed >= LIMIT) {
          incomplete = true;
          break;
        }
        observed++;
        if (entry.isSymbolicLink()) return { state: "unknown", reason: "unsafe_root" };
        if (entry.isFile() && VIDEO.has(path.extname(entry.name).toLowerCase())) video = true;
        else if (entry.isDirectory()) {
          if (current.depth >= MAX_DEPTH) incomplete = true;
          else
            pending.push({ path: path.join(current.path, entry.name), depth: current.depth + 1 });
        }
      }
      if (incomplete) break;
    }
    return incomplete
      ? { state: "unknown", reason: "incomplete" }
      : { state: video ? "contains_video" : "empty", totalObserved: observed, truncated: false };
  } catch (cause) {
    void cause;
    return { state: "unknown", reason: "unreadable" };
  }
}
