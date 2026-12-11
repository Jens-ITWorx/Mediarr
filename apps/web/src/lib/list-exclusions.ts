/**
 * ST064: the import-list exclusions, searchable by title or reason and newest first, so "why is
 * this title never added?" has an answer and a way back.
 */
export function filterExclusions<T extends { title: string; reason: string; createdAt: string }>(
  exclusions: readonly T[],
  query: string
): T[] {
  const needle = query.trim().toLowerCase();
  return exclusions
    .filter((exclusion) => !needle || `${exclusion.title} ${exclusion.reason}`.toLowerCase().includes(needle))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
