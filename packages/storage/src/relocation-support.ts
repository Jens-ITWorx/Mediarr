import { stat } from "node:fs/promises";
import path from "node:path";
import { observeMountFilesystem, type MountFilesystem } from "./capacity.js";

/** Conservative eligibility, not a replacement for the final kernel no-replace check. */
const LOCAL_RENAME_FILESYSTEMS = new Set(["ext4", "xfs", "btrfs", "tmpfs", "overlay"]);

export function relocationFilesystemEligibility(
  mount: MountFilesystem | null
): "eligible" | "unsupported" | "unknown" {
  if (!mount) return "unknown";
  return !mount.pooled && LOCAL_RENAME_FILESYSTEMS.has(mount.type) ? "eligible" : "unsupported";
}

async function existingParent(filePath: string): Promise<string | null> {
  let current = path.dirname(filePath);
  for (;;) {
    try {
      return (await stat(current)).isDirectory() ? current : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

/** No probe files: shfs/FUSE and unknown/remote mounts cannot promise source or partial parking. */
export async function reviewedRelocationSupport(
  files: readonly { sourcePath: string; targetPath: string }[],
  observe: (directory: string) => Promise<MountFilesystem | null> = observeMountFilesystem
): Promise<string | null> {
  for (const file of files) {
    for (const side of ["source", "target"] as const) {
      const parent = await existingParent(side === "source" ? file.sourcePath : file.targetPath);
      const eligibility = relocationFilesystemEligibility(parent ? await observe(parent) : null);
      if (eligibility !== "eligible")
        return `CROSS_DEVICE_${side.toUpperCase()}_FILESYSTEM_${eligibility.toUpperCase()}`;
    }
  }
  return null;
}
