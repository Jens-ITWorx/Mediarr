/**
 * OM005 — which edition fits the files you have. The evidence is the number of album tracks that
 * already have a file: an edition whose track count equals it "fits your files"; when none is
 * exact, the closest edition that holds every file is marked as the nearest. Without any file
 * nothing is marked: there is nothing to match.
 */
export type EditionFileMatch = "exact" | "closest";

export function editionFileMatches(
  releases: readonly { releaseMbid: string; trackCount: number }[],
  fileCount: number
): Map<string, EditionFileMatch> {
  const result = new Map<string, EditionFileMatch>();
  if (!Number.isSafeInteger(fileCount) || fileCount <= 0) return result;
  const exact = releases.filter((release) => release.trackCount === fileCount);
  if (exact.length > 0) {
    for (const release of exact) result.set(release.releaseMbid, "exact");
    return result;
  }
  // The nearest edition that can hold every file (never one with fewer tracks than files).
  const holding = releases.filter((release) => release.trackCount > fileCount);
  if (holding.length === 0) return result;
  const best = Math.min(...holding.map((release) => release.trackCount));
  for (const release of holding)
    if (release.trackCount === best) result.set(release.releaseMbid, "closest");
  return result;
}
