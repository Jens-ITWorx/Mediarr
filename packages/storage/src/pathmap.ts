import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Remote path mapping: translates paths reported by a download client (its own filesystem view)
 * into Mediarr-visible paths. Longest-prefix wins; separators are normalized so a Windows-style
 * client path can map into a Linux container path.
 */
export interface PathMapping {
  remotePrefix: string;
  localPrefix: string;
}

export interface ContainedMapping {
  path: string;
  root: string;
}

function normalize(p: string): string {
  const normalized = p.replace(/\\/g, "/");
  if (normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, "");
}

export class RemotePathMapper {
  readonly #mappings: { remote: string; local: string }[];

  constructor(mappings: PathMapping[]) {
    this.#mappings = mappings
      .filter((m) => m.remotePrefix.trim().length > 0 && m.localPrefix.trim().length > 0)
      .map((m) => ({ remote: normalize(m.remotePrefix), local: normalize(m.localPrefix) }))
      .sort((a, b) => b.remote.length - a.remote.length);
  }

  /** Maps a client-reported path to a local path, or returns null when no mapping applies. */
  toLocal(remotePath: string): string | null {
    return this.#map(remotePath)?.mapped ?? null;
  }

  /**
   * Map an external path and prove the existing result still resolves below the configured local
   * root. Import callers use this boundary before their first stat/readdir so a mapping cannot be
   * escaped with dot segments or a symlink inside the completed-download tree.
   */
  async toContainedLocal(remotePath: string): Promise<string | null> {
    return (await this.resolveContained(remotePath))?.path ?? null;
  }

  /** Return both the contained path and the canonical registered root for later per-file checks. */
  async resolveContained(remotePath: string): Promise<ContainedMapping | null> {
    const selected = this.#map(remotePath);
    if (!selected) return null;
    try {
      const [rootReal, mappedReal] = await Promise.all([
        realpath(path.resolve(selected.localRoot)),
        realpath(path.resolve(selected.mapped)),
      ]);
      return isWithin(rootReal, mappedReal) ? { path: mappedReal, root: rootReal } : null;
    } catch {
      return null;
    }
  }

  /** Resolve a service-generated relative destination below the configured local download root. */
  async toContainedRelative(relativePath: string): Promise<string | null> {
    if (!relativePath || path.isAbsolute(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath)) {
      return null;
    }
    const localRoot = path.resolve(this.#mappings[0]?.local ?? "");
    if (!this.#mappings[0]) return null;
    const mapped = path.resolve(localRoot, ...relativePath.replace(/\\/g, "/").split("/").filter(Boolean));
    if (!isWithin(localRoot, mapped)) return null;
    try {
      const [rootReal, mappedReal] = await Promise.all([realpath(localRoot), realpath(mapped)]);
      return isWithin(rootReal, mappedReal) ? mappedReal : null;
    } catch {
      return null;
    }
  }

  #map(remotePath: string): { localRoot: string; mapped: string } | null {
    const p = normalize(remotePath);
    for (const m of this.#mappings) {
      const same = p.toLowerCase() === m.remote.toLowerCase();
      const childPrefix = m.remote.endsWith("/") ? m.remote : `${m.remote}/`;
      const child = p.toLowerCase().startsWith(childPrefix.toLowerCase());
      if (!same && !child) continue;
      const suffix = same ? "" : p.slice(childPrefix.length);
      const segments = suffix.split("/").filter(Boolean);
      if (segments.some((segment) => segment === "." || segment === "..")) return null;
      const localRoot = m.local;
      const localChild = localRoot.endsWith("/") ? localRoot : `${localRoot}/`;
      const mapped = segments.length === 0 ? localRoot : `${localChild}${segments.join("/")}`;
      return { localRoot, mapped };
    }
    return null;
  }
}

/** Re-resolve an existing candidate immediately before planning and prove it remains under root. */
export async function containExistingPath(root: string, candidate: string): Promise<string | null> {
  try {
    const [rootReal, candidateReal] = await Promise.all([realpath(path.resolve(root)), realpath(path.resolve(candidate))]);
    return isWithin(rootReal, candidateReal) ? candidateReal : null;
  } catch {
    return null;
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && !relative.split(path.sep).includes(".."));
}
