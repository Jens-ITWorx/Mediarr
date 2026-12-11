import type { PeriodicalRepository } from "./repository.js";

/**
 * Retention (master TODO 358): keep the newest N downloaded issues of a publication. Only the
 * selection lives here; every removal goes through the caller's journaled, guarded deletion
 * (the shared attachment recycle), so retention never touches a file or a link directly.
 */
export async function periodicalRetentionCandidates(
  repo: PeriodicalRepository,
  publicationId: string,
  keepLatest: number | null,
  protectArchives: (
    candidates: readonly { identityId: string; title: string; fileAssetId: string; path: string }[]
  ) => Promise<ReadonlySet<string>>
): Promise<{ identityId: string; title: string; fileAssetId: string; path: string }[]> {
  if (keepLatest === null || keepLatest < 1) return [];
  const candidates = (await repo.downloadedIssues(publicationId)).slice(keepLatest);
  const protectedFiles = await protectArchives(candidates);
  return candidates.filter((candidate) => !protectedFiles.has(candidate.fileAssetId));
}
