import type { ParsedRelease } from "./parser.js";

/** Revision provenance captured from the selected release title at successful import. */
export interface ReleaseRevision {
  proper: boolean;
  repack: boolean;
  real: boolean;
  version: number;
}

export function releaseRevision(parsed: ParsedRelease): ReleaseRevision {
  return {
    proper: parsed.proper,
    repack: parsed.repack,
    real: parsed.real,
    version: parsed.version ?? 1,
  };
}

/** Legacy or malformed provenance is unknown, never a presumed base release. */
export function readReleaseRevision(value: string | null): ReleaseRevision | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return null;
    const revision = parsed as Record<string, unknown>;
    if (
      typeof revision.proper !== "boolean" ||
      typeof revision.repack !== "boolean" ||
      typeof revision.real !== "boolean" ||
      typeof revision.version !== "number" ||
      !Number.isSafeInteger(revision.version) ||
      revision.version < 1
    )
      return null;
    return revision as unknown as ReleaseRevision;
  } catch {
    return null;
  }
}

/** Conservative partial order: no revision dimension may regress. */
export function isStrictRevisionUpgrade(
  candidate: ReleaseRevision,
  installed: ReleaseRevision
): boolean {
  if (!isRevisionNonRegression(candidate, installed)) return false;
  const candidateFlags = [candidate.proper, candidate.repack, candidate.real];
  const installedFlags = [installed.proper, installed.repack, installed.real];
  return (
    candidate.version > installed.version ||
    candidateFlags.some((flag, index) => flag && !installedFlags[index])
  );
}

export function isRevisionNonRegression(
  candidate: ReleaseRevision,
  installed: ReleaseRevision
): boolean {
  const candidateFlags = [candidate.proper, candidate.repack, candidate.real];
  const installedFlags = [installed.proper, installed.repack, installed.real];
  if (candidate.version < installed.version) return false;
  if (installedFlags.some((flag, index) => flag && !candidateFlags[index])) return false;
  return true;
}
