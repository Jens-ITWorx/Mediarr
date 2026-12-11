import { observeMountContext } from "./mount-boundary.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { forgetRenameNoReplaceSupport, probeNoReplacePlacement } from "./fsops.js";

export interface DirectoryProbe {
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  deviceId: string | null;
  /** Ephemeral probe partition; never durable filesystem identity. */
  mountContext?: string | null;
  supportsHardlink: boolean;
  supportsReflink: boolean;
  supportsAtomicRename: boolean;
  /**
   * S1 — a verified partial can be placed without ever replacing an occupant (link(2) or kernel
   * no-replace rename). False on e.g. CIFS without hardlinks where renameat2 is also unsupported;
   * imports that place partials there are refused at planning time. Undefined when not probed.
   */
  supportsNoReplacePlacement?: boolean;
  /** a relative symlink can be created and resolves to its target; null when not probed */
  supportsSymlink: boolean | null;
  caseSensitive: boolean | null;
  freeBytes: number | null;
  totalBytes: number | null;
  filesystemType: string | null;
  warnings: string[];
}

export interface PairDiagnosis {
  sourceReadable: boolean;
  targetWritable: boolean;
  hardlinkTested: boolean;
  reflinkTested: boolean;
  strategyAvailable: boolean;
  sameDevice: boolean;
  hardlinkPossible: boolean;
  reflinkPossible: boolean;
  recommendedStrategy: "hardlink" | "reflink" | "copy";
  warnings: string[];
}

/**
 * S14 — capability results per target filesystem (device id). Probes write throwaway files, so
 * planning must not run them without FILESYSTEM_WRITE authority (e.g. under Observe/deny-all);
 * a planner without that authority infers capabilities from the last probe of the same device.
 */
const TOPOLOGY_CACHE_TTL_MS = 30 * 60 * 1000;
/**
 * P3-4 — keyed by (device, probed directory), never by device alone: an Unraid shfs mount shows
 * every user share under one device id while hardlinks work only inside one share. A cached probe
 * answers only for its own directory and directories below it on the same device.
 */
const topologyCache = new Map<string, { probe: DirectoryProbe; root: string; at: number }>();

export function cachedDeviceProbe(deviceId: string, dir: string, mountContext?: string | null): DirectoryProbe | null {
  const wanted = path.resolve(dir);
  let best: { probe: DirectoryProbe; root: string } | null = null;
  for (const [key, entry] of topologyCache) {
    if (Date.now() - entry.at > TOPOLOGY_CACHE_TTL_MS) {
      topologyCache.delete(key);
      continue;
    }
    if (entry.probe.deviceId !== deviceId) continue;
    if (process.platform === "linux") {
      if (mountContext === null) continue;
      // Callers without a live context may inspect only the exact cached directory;
      // planner authority always supplies its descriptor-bound current context.
      if (mountContext === undefined ? entry.root !== wanted : entry.probe.mountContext !== mountContext)
        continue;
    }
    const relative = path.relative(entry.root, wanted);
    const within =
      relative === "" ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    if (within && (!best || entry.root.length > best.root.length)) best = entry;
  }
  return best?.probe ?? null;
}

export function rememberDeviceProbe(probe: DirectoryProbe): void {
  if (!probe.exists || !probe.writable || probe.deviceId === null) return;
  const root = path.resolve(probe.path);
  topologyCache.set(`${probe.deviceId}\0${probe.mountContext ?? "unknown"}\0${root}`, { probe, root, at: Date.now() });
}

/** Test/diagnostic seam: forget every cached device probe. */
export function clearTopologyCache(): void {
  topologyCache.clear();
  forgetRenameNoReplaceSupport(); // S7 — per-device renameat2(RENAME_NOREPLACE) support
}

/**
 * Storage Topology Doctor probes. Every capability is tested EMPIRICALLY with throwaway files —
 * never inferred from platform or filesystem name. Plain-language warnings feed G01/G06.
 */
export async function probeDirectory(
  dir: string,
  options: {
    /** Probe symlink support too (Storage doctor only; imports never need symlinks). */
    symlink?: boolean;
  } = {}
): Promise<DirectoryProbe> {
  const probe: DirectoryProbe = {
    path: dir,
    exists: false,
    readable: false,
    writable: false,
    deviceId: null,
    supportsHardlink: false,
    supportsReflink: false,
    supportsAtomicRename: false,
    supportsSymlink: null,
    caseSensitive: null,
    freeBytes: null,
    totalBytes: null,
    filesystemType: null,
    warnings: [],
  };

  try {
    const stat = await fsp.stat(dir);
    if (!stat.isDirectory()) {
      probe.warnings.push(`"${dir}" exists but is not a directory.`);
      return probe;
    }
    probe.exists = true;
    probe.deviceId = String(stat.dev);
  } catch {
    probe.warnings.push(
      `"${dir}" does not exist or is not visible to Mediarr. On Docker/Unraid this usually means the container path mapping is missing or different from the download client's mapping.`
    );
    return probe;
  }

  try {
    await fsp.access(dir, fs.constants.R_OK);
    probe.readable = true;
  } catch {
    probe.warnings.push(`"${dir}" is not readable (check ownership/permissions, PUID/PGID).`);
  }

  const mountBefore = await observeMountContext(dir, "dir");
  probe.mountContext = mountBefore?.key ?? null;

  const token = `.mediarr-probe-${randomUUID().slice(0, 8)}`;
  const probeFile = path.join(dir, `${token}.a`);
  try {
    await fsp.writeFile(probeFile, "probe");
    probe.writable = true;

    // hardlink capability
    const linkTarget = path.join(dir, `${token}.link`);
    try {
      await fsp.link(probeFile, linkTarget);
      const [a, b] = await Promise.all([fsp.stat(probeFile), fsp.stat(linkTarget)]);
      probe.supportsHardlink = a.ino === b.ino && a.nlink >= 2;
      await fsp.unlink(linkTarget);
    } catch {
      probe.supportsHardlink = false;
    }
    // Only an unusual filesystem without hardlinks needs the (subprocess) no-replace rename probe.
    probe.supportsNoReplacePlacement =
      probe.supportsHardlink || (await probeNoReplacePlacement(dir, token));
    if (!probe.supportsNoReplacePlacement)
      probe.warnings.push(
        `"${dir}" supports neither hardlinks nor an atomic no-replace rename, so Mediarr cannot place copied files there without risking an overwrite. Copy/move imports into it are refused.`
      );

    // reflink capability (btrfs/xfs/zfs with reflink=1)
    const cloneTarget = path.join(dir, `${token}.clone`);
    try {
      await fsp.copyFile(probeFile, cloneTarget, fs.constants.COPYFILE_FICLONE_FORCE);
      probe.supportsReflink = true;
      await fsp.unlink(cloneTarget);
    } catch {
      probe.supportsReflink = false;
    }

    // atomic rename within directory
    const renameTarget = path.join(dir, `${token}.renamed`);
    try {
      await fsp.rename(probeFile, renameTarget);
      probe.supportsAtomicRename = true;
      await fsp.rename(renameTarget, probeFile);
    } catch {
      probe.supportsAtomicRename = false;
    }

    // symlink capability: a relative link must be creatable AND resolve to the probe file. Some
    // shares (SMB without unix extensions, FUSE remotes, Windows without the privilege) refuse or
    // store links that never resolve.
    // Resolution is verified by reading the probe content through the link, not by inode numbers
    // (FUSE/SMB mounts can synthesize unstable inodes). No warning: Mediarr never needs symlinks.
    if (options.symlink) {
      const symlinkTarget = path.join(dir, `${token}.symlink`);
      try {
        await fsp.symlink(path.basename(probeFile), symlinkTarget, "file");
        probe.supportsSymlink =
          (await fsp.lstat(symlinkTarget)).isSymbolicLink() &&
          (await fsp.readFile(symlinkTarget, "utf8")) === "probe";
      } catch {
        probe.supportsSymlink = false;
      }
      await fsp.unlink(symlinkTarget).catch(() => undefined);
    }

    // case sensitivity: does the upper-cased name resolve to the same file?
    const upper = path.join(dir, `${token.toUpperCase()}.A`);
    try {
      await fsp.stat(upper);
      probe.caseSensitive = false;
      probe.warnings.push(
        `"${dir}" is case-insensitive. Two names differing only in case would collide — Mediarr's collision checks account for this.`
      );
    } catch {
      probe.caseSensitive = true;
    }

    await fsp.unlink(probeFile).catch(() => undefined);
  } catch {
    probe.warnings.push(
      `"${dir}" is not writable by Mediarr (check ownership/permissions, PUID/PGID, read-only mounts).`
    );
    await fsp.unlink(probeFile).catch(() => undefined);
  }

  try {
    const sfs = await fsp.statfs(dir);
    probe.freeBytes = Number(sfs.bavail) * Number(sfs.bsize);
    probe.totalBytes = Number(sfs.blocks) * Number(sfs.bsize);
  } catch {
    // statfs unsupported — free-space gating will fail closed elsewhere
  }

  const mountAfter = await observeMountContext(dir, "dir");
  if (process.platform === "linux" && (!mountBefore || !mountAfter || mountBefore.key !== mountAfter.key ||
      mountBefore.deviceId !== mountAfter.deviceId || mountBefore.inode !== mountAfter.inode)) {
    probe.mountContext = null;
    probe.supportsHardlink = false;
    // FICLONE depends on the opened files' superblock, not VFS mount identity.
    // Unknown mount observation alone cannot erase a successfully measured clone.
    if (mountBefore && mountAfter) probe.supportsReflink = false;
    probe.supportsAtomicRename = false;
    probe.supportsNoReplacePlacement = false;
    probe.warnings.push("Mount context changed or could not be observed during capability probing.");
  }
  probe.filesystemType = await detectFilesystemType(dir);
  probe.warnings.push(
    ...filesystemAdvice(dir, probe),
    ...(onUnraid() ? unraidPathAdvice(dir) : [])
  );

  if (!options.symlink) rememberDeviceProbe(probe);
  return probe;
}

/**
 * Filesystem-specific advice (master TODO 121). The empirical probe results stay authoritative;
 * this only explains them in terms of the detected filesystem.
 */
export function filesystemAdvice(
  dir: string,
  probe: Pick<DirectoryProbe, "filesystemType" | "supportsReflink" | "supportsHardlink">
): string[] {
  const type = probe.filesystemType?.toLowerCase() ?? "";
  if (!type) return [];
  if (/^(nfs|cifs|smb)/.test(type))
    return [
      `"${dir}" is on a network filesystem (${probe.filesystemType}). Hardlinks across exports, locking and atomic renames can behave differently; prefer having the download client and library on the same export, and expect reduced import performance.`,
    ];
  if (type === "zfs")
    return [
      `"${dir}" is on ZFS. Hardlinks work only inside one dataset: keep downloads and media in the same dataset.${probe.supportsReflink ? "" : " Copy-on-write clones need OpenZFS 2.2 block cloning; imports here copy when hardlinks are not possible."}`,
    ];
  if (type === "btrfs")
    return [
      `"${dir}" is on Btrfs. Every subvolume is its own device, so hardlinks never cross subvolumes; reflink copies ${probe.supportsReflink ? "work and are used when hardlinks cannot be" : "were refused here (check the mount)"}.`,
    ];
  if (type === "xfs" && !probe.supportsReflink)
    return [
      `"${dir}" is on XFS without reflink (created with reflink=0); copies cannot share blocks, so keep downloads and media on one filesystem for hardlinks.`,
    ];
  if (type === "fuse.shfs")
    return [
      `"${dir}" is an Unraid user share (shfs). Hardlinks work only inside one share and on one disk; put downloads and media in the same share (for example /mnt/user/data) so the mover keeps them linked. A cache-only share is faster through /mnt/cache (or an exclusive share).`,
    ];
  if (type === "overlay" || type === "tmpfs")
    return [
      `"${dir}" is on ${type} inside the container, not on a mounted volume: anything written here is lost when the container is recreated. Map it to a host path.`,
    ];
  if (type.startsWith("fuse."))
    return [
      `"${dir}" is a FUSE filesystem (${probe.filesystemType}); hardlink, rename and inode behaviour depend on the backend${probe.supportsHardlink ? "" : ", and hardlinks were refused here"}.`,
    ];
  return [];
}

/** Unraid layout advice applies only where Unraid's user shares are visible. */
function onUnraid(): boolean {
  return fs.existsSync("/mnt/user");
}

/** Unraid path layout (master TODO 122): user share vs cache pool vs array disk. */
export function unraidPathAdvice(dir: string): string[] {
  const normalized = dir.replaceAll("\\", "/");
  if (/^\/mnt\/disk\d+(?:\/|$)/.test(normalized))
    return [
      `"${dir}" addresses an Unraid array disk directly. Writing past the user share skips its allocation and split rules and can leave a share's files on unexpected disks; prefer the /mnt/user path unless this is deliberate.`,
    ];
  if (/^\/mnt\/(?!user\/|user0\/|disk\d|disks\/|remotes\/|addons\/)[a-z0-9_-]+\//i.test(normalized))
    return [
      `"${dir}" addresses an Unraid pool directly (for example /mnt/cache). That is fast, but the mover does not see files written here for a share set to move to the array unless the share uses this pool.`,
    ];
  return [];
}

/** The Unraid user share a path belongs to, or null (for pair advice). */
export function unraidShareOf(dir: string): string | null {
  const match = /^\/mnt\/(?:user0?|cache|disk\d+|[a-z0-9_-]+)\/([^/]+)/i.exec(
    dir.replaceAll("\\", "/")
  );
  return match ? match[1]! : null;
}

/** Best-effort filesystem type from /proc/mounts (Linux); null elsewhere. */
async function detectFilesystemType(dir: string): Promise<string | null> {
  try {
    const mounts = await fsp.readFile("/proc/mounts", "utf8");
    const resolved = path.resolve(dir);
    let best: { mountPoint: string; type: string } | null = null;
    for (const line of mounts.split("\n")) {
      const parts = line.split(" ");
      const mountPoint = parts[1];
      const type = parts[2];
      if (!mountPoint || !type) continue;
      const decoded = mountPoint.replace(/\\040/g, " ");
      if (
        resolved === decoded ||
        resolved.startsWith(decoded.endsWith("/") ? decoded : decoded + "/")
      ) {
        if (!best || decoded.length > best.mountPoint.length) best = { mountPoint: decoded, type };
      }
    }
    return best?.type ?? null;
  } catch {
    return null;
  }
}

/** Diagnoses an import pair (download dir → library dir) and recommends a strategy. */
export async function diagnosePair(
  sourceDir: string,
  targetDir: string,
  policy: { preferHardlink: boolean; allowReflink: boolean }
): Promise<PairDiagnosis> {
  const [source, target] = await Promise.all([
    probeDirectory(sourceDir),
    probeDirectory(targetDir),
  ]);
  const warnings = [...source.warnings, ...target.warnings];
  const sameDevice =
    source.deviceId !== null && target.deviceId !== null && source.deviceId === target.deviceId;

  // st_dev equality and successful probes within each directory do not prove linking BETWEEN
  // shares/subvolumes. Use private, exclusive fixtures across the actual pair instead.
  let hardlinkPossible = false, reflinkPossible = false, hardlinkTested = false, reflinkTested = false;
  let sourceFixture: string | null = null, targetFixture: string | null = null;
  if (source.writable && target.writable) {
    try {
      sourceFixture = await fsp.mkdtemp(path.join(sourceDir, ".mediarr-pair-probe-"));
      targetFixture = await fsp.mkdtemp(path.join(targetDir, ".mediarr-pair-probe-"));
      const from = path.join(sourceFixture, "source"), linked = path.join(targetFixture, "linked");
      await fsp.writeFile(from, "probe", { flag: "wx" });
      hardlinkTested = true;
      try {
        await fsp.link(from, linked);
        const [a, b] = await Promise.all([fsp.stat(from), fsp.stat(linked)]);
        hardlinkPossible = a.dev === b.dev && a.ino === b.ino && a.nlink >= 2;
      } catch { /* Actual refusal, even if each directory independently supports links. */ }
      reflinkTested = true;
      try {
        const clone = path.join(targetFixture, "clone");
        await fsp.copyFile(from, clone, fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL);
        reflinkPossible = (await fsp.readFile(clone, "utf8")) === "probe";
      } catch { /* Actual cross-pair clone support is never inferred from filesystem labels. */ }
    } catch { /* A permission change leaves cross-pair capabilities untested. */ }
    finally {
      for (const [directory, names] of [[sourceFixture, ["source"]], [targetFixture, ["linked", "clone"]]] as const) {
        if (!directory) continue;
        for (const name of names) await fsp.unlink(path.join(directory, name)).catch(() => undefined);
        // Never recursively remove a directory that could contain an unexpected object.
        await fsp.rmdir(directory).catch(() => undefined);
      }
    }
  }

  if (!sameDevice && source.exists && target.exists) {
    warnings.push(
      `"${sourceDir}" and "${targetDir}" are on different filesystems (device ${source.deviceId} vs ${target.deviceId}). Hardlinks cannot cross these device boundaries; a permitted import needs another strategy and may duplicate storage while seeding. On Unraid/Docker, mount one shared parent (e.g. /data) into every container instead of separate /downloads and /media mounts.`
    );
  }

  const sourceShare = unraidShareOf(sourceDir);
  const targetShare = unraidShareOf(targetDir);
  if (onUnraid() && sourceShare && targetShare && sourceShare !== targetShare)
    warnings.push(
      `"${sourceDir}" (share "${sourceShare}") and "${targetDir}" (share "${targetShare}") are in different Unraid user shares; hardlinks cannot cross shares. Keep downloads and media inside one share.`
    );

  let recommendedStrategy: PairDiagnosis["recommendedStrategy"] = "copy";
  if (policy.preferHardlink && hardlinkPossible) recommendedStrategy = "hardlink";
  else if (policy.allowReflink && reflinkPossible) recommendedStrategy = "reflink";

  return { sourceReadable: source.readable, targetWritable: target.writable, hardlinkTested, reflinkTested,
    strategyAvailable: source.readable && target.writable &&
      (recommendedStrategy !== "copy" || target.supportsNoReplacePlacement === true), sameDevice, hardlinkPossible, reflinkPossible, recommendedStrategy, warnings };
}
