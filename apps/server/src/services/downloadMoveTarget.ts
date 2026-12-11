import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  RemotePathMapper,
  isWithin,
  type PathMapping,
  type RegisteredRoot,
} from "@mediarr/storage";
import {
  downloadMoveTargetSchema,
  type DownloadMoveTarget,
  type DownloadMoveBlockedReason,
} from "@mediarr/contracts/requests/download-move-completed";
import { browseImportFolder } from "./import-browser.js";

export class DownloadMoveTargetError extends Error {
  constructor(readonly reason: DownloadMoveBlockedReason) {
    super("The selected client destination needs a fresh review");
  }
}
function refuse(reason: DownloadMoveBlockedReason): never {
  throw new DownloadMoveTargetError(reason);
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const allowedRoot = (root: RegisteredRoot) =>
  ["downloads", "import"].includes(root.kind) && root.domain !== "adult";
const canonicalLocal = (value: string) => path.resolve(value);
const sameLocal = (a: string, b: string) =>
  path.relative(canonicalLocal(a), canonicalLocal(b)) === "";
function normalizeRemote(value: string) {
  const normalized = value.replace(/\\/g, "/");
  if (
    !value ||
    value.length > 2048 ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) ||
    normalized.split("/").some((part) => part === "." || part === "..")
  )
    return refuse("mapping-unavailable");
  if (normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, "");
}
/** The client namespace is explicit configuration. Neither localhost nor a matching host path
 * permits an inferred identity mapping. Every matching inverse must agree on ONE configuration. */
export function inverseDownloadMoveMapping(mappings: readonly PathMapping[], localTarget: string) {
  if (!mappings.length || mappings.length > 16 || !path.isAbsolute(localTarget))
    refuse("mapping-unavailable");
  const target = canonicalLocal(localTarget),
    matches: { remote: string; mapping: PathMapping }[] = [];
  for (const mapping of mappings) {
    if (
      !mapping ||
      typeof mapping.remotePrefix !== "string" ||
      typeof mapping.localPrefix !== "string" ||
      mapping.localPrefix.length > 2048 ||
      !path.isAbsolute(mapping.localPrefix) ||
      /[\u0000-\u001f\u007f]/.test(mapping.localPrefix)
    )
      refuse("mapping-unavailable");
    const remote = normalizeRemote(mapping.remotePrefix),
      local = canonicalLocal(mapping.localPrefix);
    if (!isWithin(local, target)) continue;
    const suffix = path.relative(local, target).split(path.sep).filter(Boolean).join("/");
    matches.push({
      remote: suffix ? `${remote.endsWith("/") ? remote : `${remote}/`}${suffix}` : remote,
      mapping,
    });
  }
  if (!matches.length) refuse("mapping-unavailable");
  if (matches.length !== 1) refuse("mapping-ambiguous");
  const selected = matches[0]!,
    roundtrip = new RemotePathMapper([...mappings]).toLocal(selected.remote);
  if (selected.remote.length > 2048) refuse("mapping-unavailable");
  if (!roundtrip || !sameLocal(roundtrip, target)) refuse("mapping-roundtrip-mismatch");
  return { remotePath: selected.remote, localPath: target, mappingDigest: hash(mappings) };
}
interface DirectoryIdentity {
  path: string;
  device: string;
  inode: string;
  realPath: string;
  birthtimeNs: string;
}
export interface DownloadMoveTargetWitness {
  selection: DownloadMoveTarget;
  localPath: string;
  remotePath: string;
  namespaceDigest: string;
  directories: DirectoryIdentity[];
}
/** A fresh inode witness for EVERY path component, rejecting even in-root symlink aliases. */
async function directoryChain(folder: string): Promise<DirectoryIdentity[]> {
  const absolute = canonicalLocal(folder),
    parsed = path.parse(absolute),
    parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  if (parts.length > 128) refuse("root-unavailable");
  const result: DirectoryIdentity[] = [];
  let current = parsed.root;
  for (const part of ["", ...parts]) {
    current = part ? path.join(current, part) : current;
    const stat = await lstat(current, { bigint: true }).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink() || stat.ino <= 0n) refuse("root-unavailable");
    const resolved = await realpath(current).catch(() => null);
    if (!resolved || !sameLocal(resolved, current)) refuse("root-unavailable");
    result.push({
      path: current,
      device: stat.dev.toString(),
      inode: stat.ino.toString(),
      realPath: resolved,
      birthtimeNs: stat.birthtimeNs.toString(),
    });
  }
  return result;
}
async function protectedPaths(roots: readonly RegisteredRoot[], extra: readonly string[]) {
  const raw = [
    ...extra,
    ...roots.filter((root) => !allowedRoot(root)).map((root) => root.path),
    ...roots.flatMap((root) => root.excludedPaths ?? []),
  ];
  return [
    ...new Set(
      (
        await Promise.all(
          raw.map(async (value) => [
            canonicalLocal(value),
            await realpath(value).catch(() => canonicalLocal(value)),
          ])
        )
      ).flat()
    ),
  ];
}
const overlaps = (candidate: string, protectedRoot: string) =>
  isWithin(protectedRoot, candidate) || isWithin(candidate, protectedRoot);
function resolveSelection(roots: readonly RegisteredRoot[], input: unknown) {
  const selection = downloadMoveTargetSchema.parse(input),
    matches = roots.filter((root) => root.id === selection.rootId);
  if (matches.length !== 1 || !allowedRoot(matches[0]!)) refuse("root-unavailable");
  if (
    path.isAbsolute(selection.relativePath) ||
    /^[A-Za-z]:/.test(selection.relativePath) ||
    selection.relativePath
      .replace(/\\/g, "/")
      .split("/")
      .some((part) => part === "." || part === ".." || part.startsWith(".mediarr"))
  )
    refuse("root-unavailable");
  const root = matches[0]!,
    absolute = path.resolve(
      root.path,
      ...selection.relativePath.replace(/\\/g, "/").split("/").filter(Boolean)
    );
  if (!isWithin(path.resolve(root.path), absolute)) refuse("root-unavailable");
  return {
    root,
    selection: {
      rootId: selection.rootId,
      relativePath: path.relative(root.path, absolute).split(path.sep).join("/"),
    },
    absolute,
  };
}
/** Dedicated EXTERNAL client target review. Workbench writable:false stays unchanged: this helper
 * grants no Mediarr filesystem write and makes no claim about the remote client's permissions. */
export async function captureDownloadMoveTarget(
  roots: readonly RegisteredRoot[],
  mappings: readonly PathMapping[],
  input: unknown,
  extraProtectedPaths: readonly string[] = []
): Promise<DownloadMoveTargetWitness> {
  const { selection, absolute } = resolveSelection(roots, input);
  const denied = await protectedPaths(roots, extraProtectedPaths);
  if (denied.some((root) => overlaps(absolute, root))) refuse("protected-namespace");
  const directories = await directoryChain(absolute),
    mapped = inverseDownloadMoveMapping(mappings, absolute);
  return {
    selection,
    localPath: absolute,
    remotePath: mapped.remotePath,
    namespaceDigest: hash({ roots, mappings, extraProtectedPaths }),
    directories,
  };
}
export async function verifyDownloadMoveTarget(
  witness: DownloadMoveTargetWitness,
  roots: readonly RegisteredRoot[],
  mappings: readonly PathMapping[],
  extraProtectedPaths: readonly string[] = []
) {
  try {
    const current = await captureDownloadMoveTarget(
      roots,
      mappings,
      witness.selection,
      extraProtectedPaths
    );
    return hash(current) === hash(witness);
  } catch {
    return false;
  }
}
/** Current content must itself belong to the configured download namespace, also for future policies. */
export async function captureDownloadMoveSourceLocation(
  roots: readonly RegisteredRoot[],
  location: string,
  extraProtectedPaths: readonly string[] = []
) {
  const absolute = canonicalLocal(location),
    denied = await protectedPaths(roots, extraProtectedPaths);
  if (!roots.some((root) => allowedRoot(root) && isWithin(canonicalLocal(root.path), absolute)))
    refuse("root-unavailable");
  if (denied.some((root) => isWithin(root, absolute))) refuse("protected-namespace");
  const stat = await lstat(absolute).catch(() => null);
  if (!stat || stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
    refuse("source-in-use");
  return directoryChain(stat.isDirectory() ? absolute : path.dirname(absolute));
}
/** Source observation for a native relocation. This grants no import/deletion authority. */
export async function captureDownloadMoveSourceDirectory(
  roots: readonly RegisteredRoot[],
  folder: string,
  extraProtectedPaths: readonly string[] = []
) {
  const absolute = path.resolve(folder),
    matches = roots.filter(
      (root) => allowedRoot(root) && isWithin(path.resolve(root.path), absolute)
    );
  if (!matches.length) refuse("root-unavailable");
  const denied = await protectedPaths(roots, extraProtectedPaths);
  if (denied.some((root) => isWithin(root, absolute))) refuse("protected-namespace");
  return directoryChain(absolute);
}
/** Existing registered-root browser, folders only. Absolute Mediarr paths never cross the DTO. */
export async function browseDownloadMoveTarget(
  roots: readonly RegisteredRoot[],
  mappings: readonly PathMapping[],
  input: unknown,
  offset = 0,
  extraProtectedPaths: readonly string[] = []
) {
  const { root, selection, absolute } = resolveSelection(roots, input),
    denied = await protectedPaths(roots, extraProtectedPaths);
  if (denied.some((protectedRoot) => isWithin(protectedRoot, absolute)))
    refuse("protected-namespace");
  await directoryChain(absolute);
  const page = await browseImportFolder([root], root.id, selection.relativePath, offset);
  let selectable = true,
    blockedReason: DownloadMoveBlockedReason | null = null;
  try {
    await captureDownloadMoveTarget(roots, mappings, selection, extraProtectedPaths);
  } catch (error) {
    selectable = false;
    blockedReason = error instanceof DownloadMoveTargetError ? error.reason : "root-unavailable";
  }
  return {
    rootId: selection.rootId,
    relativePath: selection.relativePath,
    parent: page.parent,
    entries: page.entries
      .filter(
        (entry) =>
          entry.directory && !denied.some((protectedRoot) => isWithin(protectedRoot, entry.path))
      )
      .map((entry) => ({ name: entry.name, relativePath: entry.relativePath })),
    nextOffset: page.nextOffset,
    selectable,
    blockedReason,
    proof: {
      namespace: "configured-client-path-mapping" as const,
      remoteWriteability: "not-proven" as const,
    },
  };
}
