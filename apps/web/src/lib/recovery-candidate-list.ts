/** OP111/OP112: why a recovery candidate cannot be bound, and in-page search/filter of the scanned page. */
export type RecoveryCandidateStatus = "available" | "registered" | "review";
export type RecoveryStatusFilter = "all" | RecoveryCandidateStatus;

export interface FilterableCandidate {
  status: RecoveryCandidateStatus | string;
  title: string | null;
  relativePath: string;
}

/**
 * Message key explaining why "choose existing" is blocked, or null when it is allowed.
 * Fail closed: any status that is not exactly "available" is blocked and gets a reason.
 */
export function candidateBindBlockedReason(
  status: string,
): "recoveryCandidates.blockedRegistered" | "recoveryCandidates.blockedReview" | "recoveryCandidates.blockedUnknown" | null {
  if (status === "available") return null;
  if (status === "registered") return "recoveryCandidates.blockedRegistered";
  if (status === "review") return "recoveryCandidates.blockedReview";
  return "recoveryCandidates.blockedUnknown";
}

/** Case-insensitive match on title and path; every whitespace-separated term must match. */
export function filterRecoveryCandidates<T extends FilterableCandidate>(
  candidates: readonly T[],
  query: string,
  status: RecoveryStatusFilter,
): T[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return candidates.filter((candidate) => {
    if (status !== "all" && candidate.status !== status) return false;
    const haystack = `${candidate.title ?? ""} ${candidate.relativePath}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
