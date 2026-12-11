import * as fs from "node:fs/promises";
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
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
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
  for (const rootPath of [...new Set(rootPaths.map((value) => path.resolve(value)))]) {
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
          const names = entries.filter((name) => !isMediarrInternalEntryName(name));
          const fullPaths = names.map((name) => path.join(directory, name));
          const stats = await lstatAll(io, fullPaths, check);
          check();
          for (const [index, name] of names.entries()) {
            check();
            const full = fullPaths[index]!;
            const key = foldName(name);
            const existing = folded.get(key);
            if (existing && existing !== name)
              collisions.push({ a: path.join(directory, existing), b: full });
            folded.set(key, name);
            const result = stats[index]!;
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
  // S12 — one classification per (path, expected device) per scan: callers classify the same
  // inventory several times (missing reconcile, ownership ingest, media-truth sampling). Absence
  // is never memoized: "missing" authorizes marking an asset missing, so it is always re-proven
  // against the directory as it is at call time.
  const classified = new Map<string, Promise<LibraryPresence>>();
  function classify(filePath: string, expectedDeviceId?: string | null): Promise<LibraryPresence> {
    const key = `${path.resolve(filePath)}\0${expectedDeviceId ?? ""}`;
    let result = classified.get(key);
    if (!result) {
      result = classifyUncached(filePath, expectedDeviceId);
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
    filePath: string,
    expectedDeviceId?: string | null
  ): Promise<LibraryPresence> {
    check();
    const resolved = path.resolve(filePath);
    // A nested registered root owns its subtree; an unavailable nested mount must not fall back to
    // a readable parent registration and become a false missing result.
    const root = roots
      .filter((entry) => isWithinLibraryRoot(entry.path, resolved))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!root) return "outside";
    if (!(await rootUnchanged(root))) return "unknown";
    const parts = path.relative(root.path, resolved).split(path.sep).filter(Boolean);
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
