import { nativeIndex, type Prior } from "./libraryIndex.js";
import { nativeWalk, UnstableWalk } from "./libraryWalk.js";
import { channel } from "node:diagnostics_channel";
import * as fs from "node:fs/promises";
import { rustGroups } from "./libraryGroups.js";
import path from "node:path";
import { isMediarrInternalEntryName } from "@mediarr/storage";
import type { Stats } from "node:fs";

export type LibraryPresence = "present" | "missing" | "unknown" | "outside";
export interface ScanIssue {
  path: string;
  reason: string;
}
export interface LibraryScan {
  onDisk: Set<string>;
  /** S12 — the lstat of every regular file in `onDisk`, captured during the walk */
  fileStats: Map<string, Stats>;
  collisions: { a: string; b: string }[];
  unavailable: ScanIssue[];
  classify(filePath: string, expectedDeviceId?: string | null): Promise<LibraryPresence>;
}
type ScanFs = Pick<typeof fs, "lstat" | "readdir">;
interface DirectoryEvidence {
  stat: Stats;
  children: Set<string>;
}
interface RootEvidence {
  path: string;
  stat: Stats | null;
  stable: boolean;
}

export function isWithinLibraryRoot(root: string, candidate: string): boolean {
  return isInside(path.relative(path.resolve(root), path.resolve(candidate)));
}
function isInside(relative: string): boolean {
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}
function sameIdentity(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeMs === b.birthtimeMs &&
    b.isDirectory() &&
    !b.isSymbolicLink()
  );
}
function sameDirectory(a: Stats, b: Stats): boolean {
  return sameIdentity(a, b) && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
function reason(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "unavailable";
}
/** S18 — case-fold collision key: NFC first, so decomposed and precomposed names collide too. */
function foldName(name: string): string {
  return name.normalize("NFC").toLowerCase();
}
/** S12 — bounded parallel lstat of one directory's entries, results in entry order. */
const LSTAT_CONCURRENCY = 16;
const STAT_BATCH = 512;
async function lstatAll(
  io: ScanFs,
  paths: string[],
  check: () => void
): Promise<({ stat: Stats } | { error: unknown })[]> {
  const results = new Array<{ stat: Stats } | { error: unknown }>(paths.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= paths.length) return;
      check();
      try {
        results[index] = { stat: await io.lstat(paths[index]!) };
      } catch (error) {
        results[index] = { error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(LSTAT_CONCURRENCY, paths.length) }, () => worker())
  );
  return results;
}

/**
 * Read-only inventory. Absence is evidence only when its containing directory was read completely,
 * remains unchanged and the root still has its original filesystem identity. A failed scan never
 * turns unavailable storage into missing media. Symlinks/junctions are deliberately not traversed.
 */
export async function scanLibraryRoots(
  rootPaths: string[],
  options: { signal?: AbortSignal; fs?: ScanFs } = {}
): Promise<LibraryScan> {
  let helper = process.env.MEDIARR_RUST_GROUPS;
  const io = options.fs ?? fs;
  const check = () => options.signal?.throwIfAborted();
  const onDisk = new Set<string>();
  const fileStats = new Map<string, Stats>();
  const collisions: { a: string; b: string }[] = [];
  const unavailable: ScanIssue[] = [];
  const directories = new Map<string, DirectoryEvidence>();
  const roots: RootEvidence[] = [];
  // S12 — O(1) issue dedupe (was a linear scan per issue: O(n²) on a large unavailable subtree)
  const issueKeys = new Set<string>();
  const issue = (filePath: string, why: string) => {
    const key = `${filePath}\0${why}`;
    if (issueKeys.has(key)) return;
    issueKeys.add(key);
    unavailable.push({ path: filePath, reason: why });
  };
  const resolvedRoots = [...new Set(rootPaths.map((value) => path.resolve(value)))];
  let walked = false;
  if (
    process.env.MEDIARR_RUST_SCANNER === "1" &&
    process.platform === "linux" &&
    !options.fs &&
    resolvedRoots.length
  ) {
    check();
    try {
      walked = await nativeWalk(
        resolvedRoots,
        {
          directory(directory, stat, children, isRoot) {
            directories.set(directory, { stat, children });
            if (isRoot) roots.push({ path: directory, stat, stable: true });
          },
          offline(rootPath, why) {
            roots.push({ path: rootPath, stat: null, stable: false });
            issue(rootPath, why);
          },
          file(full, stat) {
            onDisk.add(full);
            fileStats.set(full, stat);
          },
          collision(a, b) {
            collisions.push({ a, b });
          },
          issue,
          fold: foldName,
        },
        options.signal
      );
    } catch (error) {
      check();
      if (error instanceof UnstableWalk) throw error;
    }
    check();
    if (!walked) {
      // No inventory is visible until the child exits and the stream is complete.
      directories.clear();
      roots.length = collisions.length = unavailable.length = 0;
      onDisk.clear();
      fileStats.clear();
      issueKeys.clear();
      helper = undefined;
    }
    channel("mediarr.scan.walk").publish(walked ? "rust" : "fallback");
  }
  for (const rootPath of walked ? [] : resolvedRoots) {
    check();
    const root: RootEvidence = { path: rootPath, stat: null, stable: false };
    roots.push(root);
    try {
      const before = await io.lstat(rootPath);
      check();
      if (!before.isDirectory() || before.isSymbolicLink()) {
        issue(rootPath, "root-is-not-a-real-directory");
        continue;
      }
      root.stat = before;
      const pending = [rootPath];
      while (pending.length) {
        check();
        const directory = pending.pop()!;
        try {
          const first = await io.lstat(directory);
          if (!first.isDirectory() || first.isSymbolicLink()) {
            issue(directory, "symlink-or-replaced-directory");
            continue;
          }
          check();
          const entries = await io.readdir(directory);
          check();
          const folded = new Map<string, string>();
          // dedup stages and the per-root recycle bin (S2) are Mediarr-owned, never media
          const names = entries.some(isMediarrInternalEntryName)
            ? entries.filter((name) => !isMediarrInternalEntryName(name))
            : entries;
          // At most one process per scan. Keep all filesystem decisions in this walker.
          let previous: Int32Array | undefined;
          if (helper && names.length >= 256 && names.length <= 65536) {
            previous = await rustGroups(helper, names, foldName, options.signal);
            helper = undefined;
            check();
            channel("mediarr.scan.groups").publish(previous ? "rust" : "fallback");
          }
          // Keep the collision chain across batches, but release per-entry results promptly.
          for (let start = 0; start < names.length; start += STAT_BATCH) {
            const paths = names
              .slice(start, start + STAT_BATCH)
              .map((name) => path.join(directory, name));
            const stats = await lstatAll(io, paths, check);
            check();
            for (const [local, full] of paths.entries()) {
              check();
              const index = start + local;
              const name = names[index]!;
              let existing: string | undefined;
              if (previous) {
                existing = names[previous[index]!];
              } else {
                const key = foldName(name);
                existing = folded.get(key);
                folded.set(key, name);
              }
              if (existing && existing !== name)
                collisions.push({ a: path.join(directory, existing), b: full });
              const result = stats[local]!;
              if ("error" in result) {
                issue(full, reason(result.error));
                continue;
              }
              const stat = result.stat;
              if (stat.isSymbolicLink()) issue(full, "symlink-not-traversed");
              else if (stat.isDirectory()) pending.push(full);
              else if (stat.isFile()) {
                onDisk.add(full);
                fileStats.set(full, stat);
              } else issue(full, "unsupported-filesystem-entry");
            }
          }
          const after = await io.lstat(directory);
          check();
          if (sameDirectory(first, after))
            directories.set(directory, { stat: after, children: new Set(entries) });
          else issue(directory, "directory-changed-during-scan");
        } catch (error) {
          check();
          issue(directory, reason(error));
        }
      }
      const after = await io.lstat(rootPath);
      check();
      root.stable = sameIdentity(before, after);
      if (!root.stable) issue(rootPath, "root-changed-during-scan");
    } catch (error) {
      check();
      issue(rootPath, reason(error));
    }
  }

  async function rootUnchanged(root: RootEvidence): Promise<boolean> {
    check();
    if (!root.stable || !root.stat) return false;
    try {
      const current = await io.lstat(root.path);
      check();
      const unchanged = sameIdentity(root.stat, current);
      if (!unchanged) issue(root.path, "root-changed-after-scan");
      return unchanged;
    } catch (error) {
      check();
      issue(root.path, reason(error));
      return false;
    }
  }
  // Traversal is complete. Order the private lookup list once, keeping ties stable.
  roots.sort((a, b) => b.path.length - a.path.length);

  // S12 — one classification per (path, expected device) per scan: callers classify the same
  // inventory several times (missing reconcile, ownership ingest, media-truth sampling). Absence
  // is never memoized: "missing" authorizes marking an asset missing, so it is always re-proven
  // against the directory as it is at call time.
  const classified = new Map<string, Promise<LibraryPresence>>();
  function classify(filePath: string, expectedDeviceId?: string | null): Promise<LibraryPresence> {
    const resolved = path.resolve(filePath);
    const key = `${resolved}\0${expectedDeviceId ?? ""}`;
    let result = classified.get(key);
    if (!result) {
      result = classifyUncached(resolved, expectedDeviceId);
      classified.set(key, result);
      result.then(
        (presence) => {
          if (presence === "missing") classified.delete(key);
        },
        () => classified.delete(key) // a failed (e.g. aborted) classification is not memoized
      );
    }
    return result;
  }
  async function classifyUncached(
    resolved: string,
    expectedDeviceId?: string | null
  ): Promise<LibraryPresence> {
    check();
    // A nested registered root owns its subtree; an unavailable nested mount must not fall back to
    // a readable parent registration and become a false missing result.
    let root: RootEvidence | undefined;
    let relative = "";
    for (const candidate of roots) {
      relative = path.relative(candidate.path, resolved);
      if (isInside(relative)) {
        root = candidate;
        break;
      }
    }
    if (!root) return "outside";
    if (!(await rootUnchanged(root))) return "unknown";
    const parts = relative.split(path.sep).filter(Boolean);
    if (parts.length === 0) return "unknown";
    let parent = root.path;
    for (let index = 0; index < parts.length; index++) {
      check();
      const evidence = directories.get(parent);
      if (!evidence) return "unknown";
      try {
        if (!sameDirectory(evidence.stat, await io.lstat(parent))) {
          issue(parent, "directory-changed-after-scan");
          return "unknown";
        }
        const next = path.join(parent, parts[index]!);
        if (!evidence.children.has(parts[index]!)) {
          if (expectedDeviceId != null && String(evidence.stat.dev) !== expectedDeviceId) {
            issue(parent, "expected-storage-device-unavailable");
            return "unknown";
          }
          // Re-check the absent component immediately before accepting absence. ENOTDIR, EACCES and
          // transient I/O failures are unknown; only ENOENT under the proven parent is absence.
          try {
            await io.lstat(next);
            return "unknown";
          } catch (error) {
            check();
            if (reason(error) !== "ENOENT") return "unknown";
            if (!sameDirectory(evidence.stat, await io.lstat(parent))) {
              issue(parent, "directory-changed-after-scan");
              return "unknown";
            }
            check();
            // Directory timestamps can remain identical across rapid changes on coarse filesystems.
            // Re-read names only before declaring absence, fenced by the parent identity checks.
            const entries = await io.readdir(parent);
            check();
            const after = await io.lstat(parent);
            check();
            if (
              !sameDirectory(evidence.stat, after) ||
              entries.length !== evidence.children.size ||
              entries.some((name) => !evidence.children.has(name))
            ) {
              issue(parent, "directory-changed-after-scan");
              return "unknown";
            }
            return (await rootUnchanged(root)) ? "missing" : "unknown";
          }
        }
        const stat = await io.lstat(next);
        check();
        if (stat.isSymbolicLink()) return "unknown";
        if (index === parts.length - 1)
          return stat.isFile() && onDisk.has(resolved) && (await rootUnchanged(root))
            ? "present"
            : "unknown";
        if (!stat.isDirectory()) return "unknown";
        parent = next;
      } catch (error) {
        check();
        issue(parent, reason(error));
        return "unknown";
      }
    }
    return "unknown";
  }
  return { onDisk, fileStats, collisions, unavailable, classify };
}

// The integrity job only requires device IDs and change decisions. Other API
// consumers still get full Stats from scanLibraryRoots.
export async function scanIntegrityRoots(paths: string[], signal: AbortSignal) {
  const roots = [...new Set(paths.map((p) => path.resolve(p)))];
  if (process.platform === "linux" && process.env.MEDIARR_RUST_SCANNER === "1" && roots.length) {
    try {
      return await nativeIndex(roots, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof UnstableWalk) throw error;
      channel("mediarr.scan.index").publish("fallback");
    }
  }
  const scan = await scanLibraryRoots(roots, { signal, fs });
  return {
    ...scan,
    device: (file: string) => scan.fileStats.get(file)?.dev,
    async unchanged(prior: Prior) {
      const stat = scan.fileStats.get(path.resolve(prior.path));
      return (
        !!stat &&
        prior.device_id === String(stat.dev) &&
        prior.inode === String(stat.ino) &&
        Number(prior.size_bytes) === stat.size &&
        Number(prior.link_count) === stat.nlink
      );
    },
    async close() {},
  };
}

// Representation repairs require a fresh proof, never the previous integrity job's cache.
export async function proveMissingAttachment(file: string, deviceId: string | null | undefined) {
  const parent = path.dirname(file);
  const scan = await scanIntegrityRoots([parent], new AbortController().signal);
  try {
    return (await scan.classify(file, deviceId)) === "missing";
  } finally {
    await scan.close();
  }
}
