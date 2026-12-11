import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isWithin } from "@mediarr/storage";
import type { RegisteredRoot } from "@mediarr/workbench";
import { browseImportFolder } from "./import-browser.js";
import { ADULT_ROOT_ID } from "./adultScope.js";

const unavailable = () => new AppError(ErrorCode.NOT_FOUND, "The folder is unavailable in the current registered roots.", 404);
async function privatePaths(roots: RegisteredRoot[], adult: boolean) {
  if (adult) return [];
  return Promise.all(roots.filter(root => root.id === ADULT_ROOT_ID || root.domain === "adult")
    .map(async root => [path.resolve(root.path), await realpath(root.path).catch(() => path.resolve(root.path))])).then(rows => rows.flat());
}
const hidden = (candidate: string, denied: string[]) => denied.some(root => isWithin(root, candidate));

/** Same registered-root browser, with nested private roots excluded and no file-opening effects. */
export async function browseActivityFolder(roots: RegisteredRoot[], rootId: string, relative: string, offset: number, adult: boolean) {
  const root = roots.find(item => item.id === rootId), denied = await privatePaths(roots, adult);
  if (!root || hidden(path.resolve(root.path, relative), denied)) throw unavailable();
  const page = await browseImportFolder(roots, rootId, relative, offset);
  if (hidden(page.path, denied)) throw unavailable();
  return { ...page, entries: page.entries.filter(entry => !hidden(entry.path, denied)) };
}

/** The path already shown in Activity is resolved on the server; arbitrary mounts and links fail closed. */
export async function locateActivityFolder(roots: RegisteredRoot[], input: string, adult: boolean) {
  if (!path.isAbsolute(input) || /[\u0000-\u001f\u007f]/.test(input)) throw unavailable();
  const absolute = path.resolve(input), denied = await privatePaths(roots, adult);
  if (hidden(absolute, denied)) throw unavailable();
  const root = roots.filter(item => isWithin(path.resolve(item.path), absolute))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!root) throw unavailable();
  const stat = await lstat(absolute).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw unavailable();
  const folder = stat.isDirectory() ? absolute : path.dirname(absolute);
  const page = await browseActivityFolder(roots, root.id, path.relative(root.path, folder), 0, adult);
  return { rootId: root.id, relative: page.relativePath };
}
