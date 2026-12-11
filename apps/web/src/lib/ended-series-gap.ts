/**
 * FE062: an ended series that still misses episodes. No new episode will close the gap, so the
 * operator decides: search the rest or stop monitoring. Unknown end state or counts state nothing.
 */
export function endedSeriesGap(row: { ended?: boolean | undefined; episodeCount: number; episodeFileCount: number }): number | null {
  if (row.ended !== true) return null;
  if (!Number.isSafeInteger(row.episodeCount) || !Number.isSafeInteger(row.episodeFileCount)) return null;
  if (row.episodeCount <= 0 || row.episodeFileCount < 0 || row.episodeFileCount > row.episodeCount) return null;
  const missing = row.episodeCount - row.episodeFileCount;
  return missing > 0 ? missing : null;
}
