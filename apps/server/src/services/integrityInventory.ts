import path from "node:path";
import { isWithin, supportsUnregisteredMediaPath, type RegisteredRoot } from "@mediarr/workbench";
import type { LibraryScan } from "./libraryScan.js";

type Asset = { id: string; path: string };

// Disk visibility follows the owning root. Database assets may additionally be private by ID.
export function integrityInventory<T extends Asset>(
  roots: RegisteredRoot[],
  adultRoot: RegisteredRoot | null,
  adultAssetIds: ReadonlySet<string>,
  assets: T[],
  scan: Pick<LibraryScan, "classify"> & {
    onDisk: Iterable<string> & { size: number; has(path: string): boolean };
  },
  signal: AbortSignal
) {
  // Retain original root references, configured length precedence and tie order.
  const ordered = roots
    .map((root) => ({ root, absolute: path.resolve(root.path) }))
    .sort((a, b) => b.root.path.length - a.root.path.length);
  const adultPath = adultRoot && path.resolve(adultRoot.path);
  function owner(resolved: string) {
    for (const entry of ordered) if (isWithin(entry.absolute, resolved)) return entry.root;
    return undefined;
  }
  function privateResolved(resolved: string) {
    return adultPath !== null && isWithin(adultPath, resolved) && owner(resolved) === adultRoot;
  }
  const known = new Set<string>();
  const privatePaths = new Set<string>();
  const privateAssets: T[] = [];
  let publicAssets: T[] | undefined;
  for (const [index, asset] of assets.entries()) {
    const resolved = path.resolve(asset.path);
    if (scan.onDisk.has(resolved)) known.add(resolved);
    if (adultAssetIds.has(asset.id) || privateResolved(resolved)) {
      publicAssets ??= assets.slice(0, index);
      privateAssets.push(asset);
      privatePaths.add(resolved);
    } else publicAssets?.push(asset);
  }

  // Count without copying the on-disk set. Only retain unknown private candidates
  // until the private pass, so a failed classification cannot affect the public report.
  async function collectPublic() {
    const unknownFiles: string[] = [];
    const privateCandidates: string[] = [];
    let privateCount = 0;
    for (const candidate of scan.onDisk) {
      signal.throwIfAborted();
      if (!adultRoot && unknownFiles.length >= 500) break;
      if (known.has(candidate)) {
        if (privateResolved(candidate)) privateCount++;
        continue;
      }
      const root = owner(candidate);
      if (!root) continue;
      if (root === adultRoot) {
        privateCount++;
        if (supportsUnregisteredMediaPath(root, candidate)) privateCandidates.push(candidate);
      } else if (
        unknownFiles.length < 500 &&
        supportsUnregisteredMediaPath(root, candidate) &&
        (await scan.classify(candidate)) === "present"
      ) {
        unknownFiles.push(candidate);
      }
    }

    return {
      unknownFiles,
      privateCount,
      publicCount: scan.onDisk.size - privateCount,
      privateCandidates,
    };
  }

  return {
    publicAssets: publicAssets ?? assets,
    privateAssets,
    isPrivatePath: (value: string) => adultRoot !== null && privateResolved(path.resolve(value)),
    isPrivateFinding(value: string) {
      const resolved = path.resolve(value);
      return privatePaths.has(resolved) || privateResolved(resolved);
    },
    collectPublic,
  };
}
