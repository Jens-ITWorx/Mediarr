import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Registered-root containment for the Manual Import & Repair Workbench (M30).
 *
 * The workbench must never become a host filesystem browser. Every path the operator can discover,
 * analyze, plan against or import from is resolved INSIDE an explicitly registered root, and the
 * check is done on the REAL path (symlinks resolved) so a symlink planted inside a root cannot be
 * used to reach outside it. Containment failures are typed and fail closed — the caller gets a code,
 * never a filesystem error that leaks host layout.
 */

export type RootKind = "library" | "downloads" | "unpack-staging" | "recycle" | "import";

export interface RegisteredRoot {
  id: string;
  kind: RootKind;
  /** domain this root serves, when it is a per-domain library root */
  domain?: string;
  path: string;
  /** false when the workbench may read but never write/import into it */
  writable: boolean;
  /** Deployment-owned namespaces excluded from a source registration, rechecked at each use. */
  excludedPaths?: string[];
}

export type ContainmentCode =
  "ROOT_NOT_REGISTERED" | "PATH_TRAVERSAL" | "SYMLINK_ESCAPE" | "ROOT_UNAVAILABLE";

export class WorkbenchPathError extends Error {
  constructor(
    message: string,
    readonly code: ContainmentCode,
    /** operator-safe detail; never contains a resolved host path outside a registered root */
    readonly detail?: string
  ) {
    super(message);
    this.name = "WorkbenchPathError";
  }
}

export interface ContainedPath {
  root: RegisteredRoot;
  /** the caller-facing absolute path */
  absolutePath: string;
  /** fully symlink-resolved path, proven to be inside `root` */
  realPath: string;
  /** path relative to the root, always forward-slashed for stable API/UI use */
  relativePath: string;
}

/** True when `child` is `parent` itself or lies beneath it, comparing whole path segments only. */
export function isWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  // "" = the root itself. A leading ".." (or an absolute rel on Windows across drives) escapes.
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).includes("..");
}

/**
 * Resolve the deepest existing ancestor's real path and re-append the not-yet-existing remainder.
 * A plan targets files that do not exist yet, so containment must still be provable for them: the
 * existing part is symlink-resolved, and the remainder is a pure lexical suffix that cannot
 * introduce a link (it does not exist).
 */
export async function realPathAllowingMissing(target: string): Promise<string> {
  let current = path.resolve(target);
  const trailing: string[] = [];
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch (error) {
      // S15 — only a component that does not exist is "missing". An unreadable, looping or
      // otherwise unresolvable component is not evidence of containment, and an entry that exists
      // (lstat succeeds) but cannot be resolved is a dangling or broken link: refuse both.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT")
        throw new WorkbenchPathError(
          "path cannot be resolved",
          code === "ELOOP" ? "SYMLINK_ESCAPE" : "ROOT_UNAVAILABLE"
        );
      const present = await fsp.lstat(current).then(
        () => true,
        (lstatError: NodeJS.ErrnoException) => {
          if (lstatError.code === "ENOENT") return false;
          throw new WorkbenchPathError("path cannot be resolved", "ROOT_UNAVAILABLE");
        }
      );
      if (present)
        throw new WorkbenchPathError(
          "path is a link that cannot be resolved",
          "SYMLINK_ESCAPE",
          "A link inside the root does not resolve; the workbench refuses to follow it."
        );
      const parent = path.dirname(current);
      if (parent === current) {
        // reached the filesystem root without finding anything that exists
        return path.resolve(target);
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

export interface TargetContainmentEvidence {
  rootPath: string;
  rootRealPath: string;
  rootDeviceId: string;
  rootInode: string;
  relativePath: string;
  targetPath: string;
}

async function existingAncestor(target: string): Promise<string> {
  let current = path.resolve(target);
  for (;;) {
    try {
      await fsp.lstat(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current)
        throw new WorkbenchPathError("target root is unavailable", "ROOT_UNAVAILABLE");
      current = parent;
    }
  }
}

/** Capture the directory object and exact relative target approved by the operator. */
export async function captureTargetContainment(
  rootPath: string,
  targetPath: string
): Promise<TargetContainmentEvidence> {
  const declaredRootRealPath = await realPathAllowingMissing(rootPath);
  const targetRealPath = await realPathAllowingMissing(targetPath);
  if (!isWithin(declaredRootRealPath, targetRealPath)) {
    throw new WorkbenchPathError("target escapes its reviewed root", "SYMLINK_ESCAPE");
  }
  // A newly configured per-domain library directory may not exist until its first import. Anchor
  // the evidence to its deepest existing ancestor; exact target-relative evidence still prevents
  // the plan from authorizing any sibling path.
  const rootAnchor = await existingAncestor(rootPath);
  const rootRealPath = await fsp.realpath(rootAnchor);
  const rootStat = await fsp.stat(rootRealPath, { bigint: true });
  if (!rootStat.isDirectory())
    throw new WorkbenchPathError("target root is not a directory", "ROOT_UNAVAILABLE");
  if (!isWithin(rootRealPath, targetRealPath)) {
    throw new WorkbenchPathError("target escapes its reviewed root", "SYMLINK_ESCAPE");
  }
  return {
    rootPath: path.resolve(rootAnchor),
    rootRealPath,
    rootDeviceId: rootStat.dev.toString(),
    rootInode: rootStat.ino.toString(),
    relativePath: path.relative(rootRealPath, targetRealPath).split(path.sep).join("/"),
    targetPath: path.resolve(targetPath),
  };
}

/** Re-prove root identity and parent containment immediately before a target filesystem effect. */
export async function verifyTargetContainment(
  evidence: TargetContainmentEvidence
): Promise<boolean> {
  try {
    const currentRootReal = await fsp.realpath(evidence.rootPath);
    if (path.resolve(currentRootReal) !== path.resolve(evidence.rootRealPath)) return false;
    const rootStat = await fsp.stat(currentRootReal, { bigint: true });
    if (
      !rootStat.isDirectory() ||
      rootStat.dev.toString() !== evidence.rootDeviceId ||
      rootStat.ino.toString() !== evidence.rootInode
    )
      return false;
    const expectedTarget = path.resolve(
      currentRootReal,
      ...evidence.relativePath.split("/").filter(Boolean)
    );
    if (!isWithin(currentRootReal, expectedTarget)) return false;
    const currentTarget = await realPathAllowingMissing(evidence.targetPath);
    return (
      path.resolve(currentTarget) === expectedTarget && isWithin(currentRootReal, currentTarget)
    );
  } catch {
    return false;
  }
}

/**
 * S16 — a per-step containment fence for a multi-target journal plan. The executor calls
 * `verifyTarget` with each step's target: the final file (hardlink/reflink/place/verify), its
 * `.mediarr-partial` (copy/partial verify) or its directory (mkdir). Every evidence record that
 * step can affect is re-proven; a path no evidence covers fails closed.
 */
export function targetContainmentVerifier(
  evidence: Iterable<TargetContainmentEvidence>,
  extra?: (targetPath: string) => Promise<boolean>
): (targetPath: string) => Promise<boolean> {
  const byTarget = new Map<string, TargetContainmentEvidence>();
  for (const entry of evidence) byTarget.set(path.resolve(entry.targetPath), entry);
  return async (stepTarget: string) => {
    if (!stepTarget) return false;
    const resolved = path.resolve(stepTarget);
    const base = path.basename(resolved);
    const partialOf =
      base.startsWith(".") && base.endsWith(".mediarr-partial")
        ? path.join(path.dirname(resolved), base.slice(1, -".mediarr-partial".length))
        : null;
    const exact = byTarget.get(resolved) ?? (partialOf ? byTarget.get(partialOf) : undefined);
    const matches = exact
      ? [exact]
      : [...byTarget.values()].filter(
          (entry) => path.dirname(path.resolve(entry.targetPath)) === resolved
        );
    if (matches.length === 0) return false;
    for (const entry of matches) if (!(await verifyTargetContainment(entry))) return false;
    return extra ? extra(stepTarget) : true;
  };
}

/**
 * Prove `candidate` resolves inside one of `roots`. Rejects traversal and symlink escape. The check
 * is done twice on purpose: lexically on the resolved path (cheap, catches `..`) and then on the
 * symlink-resolved real path (catches a link inside the root pointing out of it).
 */
export async function containPath(
  candidate: string,
  roots: RegisteredRoot[]
): Promise<ContainedPath> {
  if (candidate.includes("\0")) {
    throw new WorkbenchPathError("path contains a null byte", "PATH_TRAVERSAL");
  }
  const absolutePath = path.resolve(candidate);
  const resolvedRoots: { root: RegisteredRoot; real: string }[] = [];
  for (const root of roots) {
    resolvedRoots.push({ root, real: await realPathAllowingMissing(root.path) });
  }

  // Preserve the authority of the requested declaration. Resolving a read-only download alias
  // must never promote it to a different writable library registration. Explicit declarations
  // take precedence over canonical aliases; any matching read-only scope remains restrictive.
  const selectRoot = (matches: typeof resolvedRoots) =>
    matches
      .filter((entry) => !entry.root.writable)
      .sort((a, b) => path.resolve(b.root.path).length - path.resolve(a.root.path).length)[0] ??
    matches[0];
  const declared = resolvedRoots.filter((r) => isWithin(path.resolve(r.root.path), absolutePath));
  const lexical = selectRoot(
    declared.length > 0 ? declared : resolvedRoots.filter((r) => isWithin(r.real, absolutePath))
  );
  if (!lexical) {
    throw new WorkbenchPathError(
      "path is not inside any registered root",
      "ROOT_NOT_REGISTERED",
      "The workbench only operates within registered roots."
    );
  }

  // 2. real containment in that same declaration, including when another registered root exists
  const realPath = await realPathAllowingMissing(absolutePath);
  if (!isWithin(lexical.real, realPath)) {
    throw new WorkbenchPathError(
      "path resolves outside its selected registered root",
      "SYMLINK_ESCAPE",
      "A link inside the root points outside it; the workbench refuses to follow it."
    );
  }

  for (const excluded of lexical.root.excludedPaths ?? []) {
    const excludedReal = await realPathAllowingMissing(excluded);
    if (isWithin(excludedReal, lexical.real) || isWithin(lexical.real, excludedReal)) {
      throw new WorkbenchPathError(
        "registered source root overlaps an excluded namespace",
        "ROOT_UNAVAILABLE",
        "This source root overlaps a protected application or library folder."
      );
    }
  }

  return {
    root: lexical.root,
    absolutePath,
    realPath,
    relativePath: path.relative(lexical.real, realPath).split(path.sep).join("/"),
  };
}

/** Contain a path and additionally require the resolved root to be writable (import targets). */
export async function containWritablePath(
  candidate: string,
  roots: RegisteredRoot[]
): Promise<ContainedPath> {
  const contained = await containPath(candidate, roots);
  if (!contained.root.writable) {
    throw new WorkbenchPathError(
      `root "${contained.root.id}" is read-only for the workbench`,
      "ROOT_UNAVAILABLE",
      "This root is registered read-only; imports cannot target it."
    );
  }
  return contained;
}
