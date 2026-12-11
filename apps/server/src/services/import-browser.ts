import { opendir, lstat } from "node:fs/promises";
import path from "node:path";
import { isMediarrInternalEntryName } from "@mediarr/storage";
import { containPath, WorkbenchPathError, type RegisteredRoot } from "@mediarr/workbench";

/** Read one level of a registered mount. Links are never offered as navigation targets. */
export async function browseImportFolder(
  roots: RegisteredRoot[],
  rootId: string,
  relative = "",
  offset = 0
) {
  const root = roots.find((item) => item.id === rootId);
  if (!root) throw new WorkbenchPathError("Select a registered root", "ROOT_NOT_REGISTERED");
  const folder = await containPath(path.resolve(root.path, relative), [root]);
  // Reject links on every component, even links pointing back inside the root.
  const parts = path
    .relative(path.resolve(root.path), folder.absolutePath)
    .split(path.sep)
    .filter(Boolean);
  // The per-root recycle bin (S2) and dedup stages are never manual-import sources.
  if (parts.some(isMediarrInternalEntryName))
    throw new WorkbenchPathError("Folder is unavailable or is a link", "ROOT_UNAVAILABLE");
  let current = path.resolve(root.path);
  for (const part of ["", ...parts]) {
    current = part ? path.join(current, part) : current;
    const stat = await lstat(current).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink())
      throw new WorkbenchPathError("Folder is unavailable or is a link", "ROOT_UNAVAILABLE");
  }
  const entries: { name: string; path: string; relativePath: string; directory: boolean }[] = [];
  const dir = await opendir(folder.absolutePath);
  let index = 0;
  let more = false;
  for await (const entry of dir) {
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) continue;
    if (isMediarrInternalEntryName(entry.name)) continue;
    if (index++ < offset) continue;
    if (entries.length === 200) {
      more = true;
      break;
    }
    const absolute = path.join(folder.absolutePath, entry.name);
    entries.push({
      name: entry.name,
      path: absolute,
      relativePath: path.relative(root.path, absolute),
      directory: entry.isDirectory(),
    });
  }
  entries.sort(
    (a, b) =>
      Number(b.directory) - Number(a.directory) ||
      a.name.localeCompare(b.name, undefined, { numeric: true })
  );
  return {
    rootId,
    path: folder.absolutePath,
    relativePath: path.relative(root.path, folder.absolutePath),
    parent: parts.length ? path.relative(root.path, path.dirname(folder.absolutePath)) : null,
    entries,
    nextOffset: more ? offset + entries.length : null,
  };
}
