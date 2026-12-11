export interface ImportReviewEvidence {
  filePath: string;
  domain: string | null;
  targetPath: string | null;
  strategy: "hardlink" | "copy" | "move" | "register";
  sizeBytes: number;
  confidence: number;
  status: "matched" | "review" | "unsupported";
  ownership: {
    classification: string;
    torrentOwned: boolean;
    owners: unknown[];
  } | null;
  representationTarget: string | null;
  identityRevision?: string | null;
}

/**
 * A plan may only be built from a measured source and explicit ownership evidence.
 * In particular, missing ownership is not equivalent to an ownerless source.
 */
export function importReviewItem(
  candidate: ImportReviewEvidence,
  targetPath = candidate.targetPath
) {
  if (
    candidate.status !== "matched" ||
    candidate.confidence < 0.45 ||
    !candidate.domain ||
    !candidate.ownership ||
    typeof candidate.ownership.classification !== "string" ||
    candidate.ownership.classification.trim().length === 0 ||
    !Array.isArray(candidate.ownership.owners) ||
    !targetPath ||
    !Number.isFinite(candidate.sizeBytes) ||
    candidate.sizeBytes <= 0
  )
    return null;

  return {
    filePath: candidate.filePath,
    domain: candidate.domain,
    targetPath,
    strategy: candidate.strategy,
    sizeBytes: candidate.sizeBytes,
    preserveSource: candidate.strategy === "register" || candidate.ownership.torrentOwned,
    ownershipExpectation: `${candidate.ownership.classification}:${candidate.ownership.owners.length}`,
    representationTarget: candidate.representationTarget,
    ...(candidate.identityRevision
      ? { identityRevision: candidate.identityRevision }
      : candidate.domain === "book"
        ? { identityRevision: null }
        : {}),
  };
}
