/**
 * VI061/FS057/VI069: how full a disk is, from the free and total bytes a root reports. A disk
 * counts as low below 10% free or under 50 GB free, whichever bites first.
 */
const LOW_SHARE = 0.1;
const LOW_BYTES = 50 * 1000 ** 3;

export interface DiskSpace {
  freeBytes: number;
  totalBytes: number | null;
  usedFraction: number | null;
  low: boolean;
}

export function diskSpace(freeBytes: number | null | undefined, totalBytes: number | null | undefined): DiskSpace | null {
  if (typeof freeBytes !== "number" || !Number.isFinite(freeBytes) || freeBytes < 0) return null;
  const total = typeof totalBytes === "number" && Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null;
  const usedFraction = total ? Math.min(1, Math.max(0, (total - freeBytes) / total)) : null;
  const low = freeBytes < LOW_BYTES || (total !== null && freeBytes / total < LOW_SHARE);
  return { freeBytes, totalBytes: total, usedFraction, low };
}

/** Characters no common filesystem allows in a folder name. */
const UNSAFE = /[<>:"/\\|?*\u0000-\u001f]/g;

/** VI061: the folder a new title lands in, by root label — never the host path. */
export function titleFolderPreview(rootLabel: string, title: string, year: number | null | undefined): string {
  const name = title.replace(UNSAFE, "").replace(/\s+/g, " ").trim() || "?";
  return `${rootLabel}/${year ? `${name} (${year})` : name}/`;
}
