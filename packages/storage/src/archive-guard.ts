/**
 * Pure, deterministic archive safety policy. Container adapters must enumerate every entry and
 * obtain an approved plan before creating any output. This module performs no I/O, which keeps the
 * security decision identical for ZIP, RAR and 7z backends.
 *
 * The policy handles Windows
 * alternate data streams/device names, case-fold collisions and cross-platform extraction.
 */

export type ArchiveEntryKind = "file" | "directory" | "symlink" | "other";

export interface ArchiveEntryDescriptor {
  path: string;
  uncompressedSize: number;
  /** Some solid RAR/7z listings cannot attribute packed bytes per entry. */
  compressedSize: number | null;
  kind?: ArchiveEntryKind;
}

export interface UnpackBudget {
  maxArchives: number;
  maxEntries: number;
  maxTotalUncompressedBytes: number;
  maxEntryUncompressedBytes: number;
  maxCompressionRatio: number;
  maxRecursionDepth: number;
  /** Ratio checks start at this size so tiny metadata files do not produce meaningless ratios. */
  compressionRatioFloorBytes: number;
}

export const DEFAULT_UNPACK_BUDGET: Readonly<UnpackBudget> = Object.freeze({
  maxArchives: 100,
  maxEntries: 10_000,
  maxTotalUncompressedBytes: 100 * 1024 ** 3,
  maxEntryUncompressedBytes: 50 * 1024 ** 3,
  maxCompressionRatio: 200,
  maxRecursionDepth: 2,
  compressionRatioFloorBytes: 64 * 1024,
});

export type ArchiveRejectionCode =
  | "PATH_EMPTY"
  | "PATH_NUL"
  | "PATH_ABSOLUTE"
  | "PATH_DRIVE"
  | "PATH_UNC"
  | "PATH_TRAVERSAL"
  | "PATH_UNSAFE_WINDOWS_NAME"
  | "PATH_COLLISION"
  | "ENTRY_KIND_UNSUPPORTED"
  | "ENTRY_SIZE_INVALID"
  | "BUDGET_MAX_ENTRIES"
  | "BUDGET_ENTRY_BYTES"
  | "BUDGET_TOTAL_BYTES"
  | "BUDGET_COMPRESSION_RATIO"
  | "BUDGET_RECURSION_DEPTH";

export interface ArchiveRejection {
  code: ArchiveRejectionCode;
  message: string;
  entryIndex?: number;
  entryPath?: string;
  limit?: number;
  actual?: number;
}

export interface PlannedArchiveEntry {
  index: number;
  /** POSIX-normalized relative path. Adapters map its segments under their staging root. */
  path: string;
  segments: string[];
  kind: "file" | "directory";
  uncompressedBytes: number;
}

export interface ArchiveExtractionPlan {
  depth: number;
  entries: PlannedArchiveEntry[];
  totalUncompressedBytes: number;
}

export type ArchivePlanResult =
  { ok: true; plan: ArchiveExtractionPlan } | { ok: false; rejection: ArchiveRejection };

const DRIVE_PREFIX = /^[A-Za-z]:/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function rejected(
  code: ArchiveRejectionCode,
  message: string,
  extra: Omit<ArchiveRejection, "code" | "message"> = {}
): { ok: false; rejection: ArchiveRejection } {
  return { ok: false, rejection: { code, message, ...extra } };
}

/**
 * Interpret both slash styles as separators and return a platform-neutral, relative path. The
 * Windows restrictions are applied on every host so an archive approved on Linux cannot become an
 * ADS/device-path exploit when the same release is later processed on Windows.
 */
export function normalizeArchiveEntryPath(
  raw: string
): { ok: true; path: string; segments: string[] } | { ok: false; rejection: ArchiveRejection } {
  if (raw.length === 0) return rejected("PATH_EMPTY", "archive entry path is empty");
  if (raw.includes("\0"))
    return rejected("PATH_NUL", "archive entry path contains a NUL byte", { entryPath: raw });

  const unified = raw.replace(/\\/g, "/");
  if (unified.startsWith("//"))
    return rejected("PATH_UNC", "archive entry is a UNC path", { entryPath: raw });
  if (DRIVE_PREFIX.test(unified))
    return rejected("PATH_DRIVE", "archive entry has a drive designator", { entryPath: raw });
  if (unified.startsWith("/"))
    return rejected("PATH_ABSOLUTE", "archive entry is absolute", { entryPath: raw });

  const segments: string[] = [];
  for (const segment of unified.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..")
      return rejected("PATH_TRAVERSAL", "archive entry contains a parent segment", {
        entryPath: raw,
      });
    if (
      segment.includes(":") ||
      /[<>"|?*]/.test(segment) ||
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      WINDOWS_DEVICE.test(segment)
    ) {
      return rejected(
        "PATH_UNSAFE_WINDOWS_NAME",
        "archive entry contains a Windows device, alternate stream or ambiguous name",
        { entryPath: raw }
      );
    }
    segments.push(segment);
  }
  if (segments.length === 0)
    return rejected("PATH_EMPTY", "archive entry resolves to no path segments", { entryPath: raw });
  return { ok: true, path: segments.join("/"), segments };
}

function validSize(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Validate and account the complete central-directory/listing before extraction starts. */
export function planArchiveExtraction(
  entries: readonly ArchiveEntryDescriptor[],
  budget: Readonly<UnpackBudget> = DEFAULT_UNPACK_BUDGET,
  depth = 0
): ArchivePlanResult {
  if (!Number.isSafeInteger(depth) || depth < 0 || depth > budget.maxRecursionDepth) {
    return rejected("BUDGET_RECURSION_DEPTH", "archive nesting exceeds the recursion budget", {
      limit: budget.maxRecursionDepth,
      actual: depth,
    });
  }
  if (entries.length > budget.maxEntries) {
    return rejected("BUDGET_MAX_ENTRIES", "archive contains too many entries", {
      limit: budget.maxEntries,
      actual: entries.length,
    });
  }

  let total = 0;
  const planned: PlannedArchiveEntry[] = [];
  const caseFolded = new Map<string, string>();
  const filePaths = new Set<string>();
  const descendantPrefixes = new Set<string>();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const kind = entry.kind ?? "file";
    if (kind !== "file" && kind !== "directory") {
      return rejected("ENTRY_KIND_UNSUPPORTED", `archive entry kind ${kind} is not extractable`, {
        entryIndex: index,
        entryPath: entry.path,
      });
    }
    const normalized = normalizeArchiveEntryPath(entry.path);
    if (!normalized.ok) {
      return { ok: false, rejection: { ...normalized.rejection, entryIndex: index } };
    }
    if (
      !validSize(entry.uncompressedSize) ||
      (entry.compressedSize !== null && !validSize(entry.compressedSize))
    ) {
      return rejected("ENTRY_SIZE_INVALID", "archive entry has an invalid declared size", {
        entryIndex: index,
        entryPath: normalized.path,
      });
    }

    const folded = normalized.path.toLocaleLowerCase("en-US");
    const prior = caseFolded.get(folded);
    if (prior) {
      return rejected(
        "PATH_COLLISION",
        `archive entries collide: ${prior} and ${normalized.path}`,
        {
          entryIndex: index,
          entryPath: normalized.path,
        }
      );
    }
    caseFolded.set(folded, normalized.path);
    // Normalized segments are separated by a literal slash, which also
    // separates case contexts. Reuse the folded path for ancestor checks.
    for (let slash = folded.indexOf("/"); slash !== -1; slash = folded.indexOf("/", slash + 1)) {
      const prefix = folded.slice(0, slash);
      if (filePaths.has(prefix)) {
        return rejected("PATH_COLLISION", `file entry is an ancestor of ${normalized.path}`, {
          entryIndex: index,
          entryPath: normalized.path,
        });
      }
      descendantPrefixes.add(prefix);
    }
    if (kind === "file" && descendantPrefixes.has(folded)) {
      return rejected("PATH_COLLISION", `file entry conflicts with a directory path: ${normalized.path}`, {
        entryIndex: index,
        entryPath: normalized.path,
      });
    }
    if (kind === "file") filePaths.add(folded);

    if (kind === "directory") {
      planned.push({
        index,
        path: normalized.path,
        segments: normalized.segments,
        kind,
        uncompressedBytes: 0,
      });
      continue;
    }
    if (entry.uncompressedSize > budget.maxEntryUncompressedBytes) {
      return rejected("BUDGET_ENTRY_BYTES", "archive entry exceeds the per-entry byte budget", {
        entryIndex: index,
        entryPath: normalized.path,
        limit: budget.maxEntryUncompressedBytes,
        actual: entry.uncompressedSize,
      });
    }
    if (
      entry.compressedSize !== null &&
      entry.uncompressedSize >= budget.compressionRatioFloorBytes
    ) {
      const ratio =
        entry.compressedSize === 0
          ? entry.uncompressedSize === 0
            ? 0
            : Number.POSITIVE_INFINITY
          : entry.uncompressedSize / entry.compressedSize;
      if (ratio > budget.maxCompressionRatio) {
        return rejected(
          "BUDGET_COMPRESSION_RATIO",
          "archive entry exceeds the compression-ratio budget",
          {
            entryIndex: index,
            entryPath: normalized.path,
            limit: budget.maxCompressionRatio,
            actual: ratio,
          }
        );
      }
    }
    total += entry.uncompressedSize;
    if (!Number.isSafeInteger(total) || total > budget.maxTotalUncompressedBytes) {
      return rejected("BUDGET_TOTAL_BYTES", "archive exceeds the total uncompressed-byte budget", {
        entryIndex: index,
        entryPath: normalized.path,
        limit: budget.maxTotalUncompressedBytes,
        actual: total,
      });
    }
    planned.push({
      index,
      path: normalized.path,
      segments: normalized.segments,
      kind,
      uncompressedBytes: entry.uncompressedSize,
    });
  }
  return { ok: true, plan: { depth, entries: planned, totalUncompressedBytes: total } };
}
