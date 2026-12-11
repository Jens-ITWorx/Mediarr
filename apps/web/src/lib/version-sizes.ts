/**
 * FS066: disk space per version (representation slot) and for the title as a whole. A version's
 * size is the present file it points at, matched by exact path; a version whose file is not among
 * the title's present files, or has no known size, has an unknown size (null), never zero.
 */
export function versionSizes(
  versions: readonly { slot: string; filePath: string | null }[],
  files: readonly { path: string; size_bytes?: number | null; missing_since?: string | null }[]
): { bySlot: Map<string, number | null>; totalBytes: number | null } {
  const present = files.filter((file) => !file.missing_since);
  const sizeOf = (file: (typeof present)[number] | undefined) =>
    file && typeof file.size_bytes === "number" && Number.isFinite(file.size_bytes) && file.size_bytes >= 0
      ? file.size_bytes
      : null;
  const bySlot = new Map<string, number | null>();
  for (const version of versions)
    bySlot.set(version.slot, version.filePath ? sizeOf(present.find((file) => file.path === version.filePath)) : null);
  const sizes = present.map(sizeOf);
  const totalBytes = present.length > 0 && sizes.every((size) => size !== null) ? sizes.reduce<number>((sum, size) => sum + size!, 0) : null;
  return { bySlot, totalBytes };
}
