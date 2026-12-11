import { stat } from "node:fs/promises";
import path from "node:path";
import {
  isDurableMediaIntegrityEvidence,
  isMediaIntegrityEvidenceFresh,
  mediaIntegritySourceSnapshot,
} from "@mediarr/storage";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";

/**
 * Corruption evidence review shared by the Integrity report and corruption repair: a finding is
 * reviewable only when durable full-decode evidence says "corrupt" AND is still fresh for the
 * current bytes of a file contained in its deepest registered library root.
 */
export type CorruptionReviewStatus = "reviewable" | "stale" | "unavailable";

export interface CorruptionEvidenceFinding {
  assetId: string;
  status: CorruptionReviewStatus;
  reviewable: boolean;
  rootId?: string;
  domain?: string;
  relativePath?: string;
  unavailableReason?:
    "unregistered_root" | "root_unavailable" | "source_unavailable" | "path_not_contained";
}

/**
 * The durable Integrity report contains host paths so server-side recovery can revalidate them.
 * A UI response may expose only a relative path below a currently registered library root. This is
 * deliberately lexical: it is explanatory evidence, never an authority for a filesystem action.
 */
export function safeLibraryRelativePath(rootPath: string, candidatePath: string): string | null {
  if (!path.isAbsolute(candidatePath)) return null;
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes(".."))
    return null;
  return relative.split(path.sep).join("/");
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function persistedFullDecodeCorruption(mediaInfo: string | null) {
  if (!mediaInfo) return null;
  try {
    const parsed = JSON.parse(mediaInfo) as unknown;
    const record = isRecord(parsed) ? parsed.integrity : undefined;
    if (
      !isDurableMediaIntegrityEvidence(record) ||
      record.evidence.status !== "corrupt" ||
      record.evidence.corruptionChecked !== true ||
      record.evidence.corruptionOutcome !== "ffmpeg-frame-errors-v1" ||
      record.evidence.contentProtection !== "clear"
    ) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

export function corruptionFinding(
  assetId: string,
  status: CorruptionReviewStatus,
  options: Omit<CorruptionEvidenceFinding, "assetId" | "status" | "reviewable"> = {}
): CorruptionEvidenceFinding {
  return { assetId, status, reviewable: status === "reviewable", ...options };
}

export async function classifyCorruptionAsset(
  asset: { id: string; path: string; media_info: string | null },
  libraryRoots: RegisteredRoot[]
): Promise<CorruptionEvidenceFinding | null> {
  const evidence = persistedFullDecodeCorruption(asset.media_info);
  if (!evidence) return null;

  const match = libraryRoots
    .map((root) => ({ root, relativePath: safeLibraryRelativePath(root.path, asset.path) }))
    .filter(
      (candidate): candidate is { root: RegisteredRoot; relativePath: string } =>
        candidate.relativePath !== null
    )
    .sort((a, b) => b.root.path.length - a.root.path.length)[0];
  if (!match) {
    return corruptionFinding(asset.id, "unavailable", { unavailableReason: "unregistered_root" });
  }

  const rootStat = await stat(match.root.path).catch(() => null);
  if (!rootStat?.isDirectory()) {
    return corruptionFinding(asset.id, "unavailable", { unavailableReason: "root_unavailable" });
  }

  let contained: Awaited<ReturnType<typeof containPath>>;
  try {
    // Check only the deepest lexical root. An unavailable nested root must not silently fall
    // back to a broader parent library root.
    contained = await containPath(asset.path, [match.root]);
  } catch {
    return corruptionFinding(asset.id, "unavailable", { unavailableReason: "path_not_contained" });
  }
  if (contained.root.id !== match.root.id || !contained.relativePath) {
    return corruptionFinding(asset.id, "unavailable", { unavailableReason: "path_not_contained" });
  }

  const safePath = {
    rootId: match.root.id,
    ...(match.root.domain ? { domain: match.root.domain } : {}),
    relativePath: contained.relativePath,
  };
  let current: Awaited<ReturnType<typeof mediaIntegritySourceSnapshot>>;
  try {
    current = await mediaIntegritySourceSnapshot(contained.realPath);
  } catch {
    return corruptionFinding(asset.id, "unavailable", {
      ...safePath,
      unavailableReason: "source_unavailable",
    });
  }

  let currentContainment: Awaited<ReturnType<typeof containPath>>;
  try {
    // Re-resolve after the source snapshot; a symlink or registered root may have changed while
    // the current bytes were being checked.
    currentContainment = await containPath(asset.path, [match.root]);
  } catch {
    return corruptionFinding(asset.id, "unavailable", { unavailableReason: "path_not_contained" });
  }
  const currentRootStat = await stat(match.root.path).catch(() => null);
  if (!currentRootStat?.isDirectory()) {
    return corruptionFinding(asset.id, "unavailable", { unavailableReason: "root_unavailable" });
  }
  if (currentContainment.root.id !== match.root.id || !currentContainment.relativePath) {
    return corruptionFinding(asset.id, "unavailable", { unavailableReason: "path_not_contained" });
  }
  const currentSafePath = {
    rootId: match.root.id,
    ...(match.root.domain ? { domain: match.root.domain } : {}),
    relativePath: currentContainment.relativePath,
  };
  const sameContainedSource =
    path.resolve(currentContainment.realPath) === path.resolve(contained.realPath) &&
    currentContainment.relativePath === contained.relativePath;
  return sameContainedSource && isMediaIntegrityEvidenceFresh(evidence, current)
    ? corruptionFinding(asset.id, "reviewable", currentSafePath)
    : corruptionFinding(asset.id, "stale", currentSafePath);
}
