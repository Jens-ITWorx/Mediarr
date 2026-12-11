/**
 * OP115: where a paged recovery scan is. Without a server total the position is the item range
 * seen so far ("items 101–200"), never an estimated total; the position is remembered per root in
 * this browser so a scan can be resumed where the operator stopped.
 */
export interface ScanPosition {
  /** cursor of every page visited, the first page being null */
  cursors: (string | null)[];
  /** candidate count of every page before the current one */
  counts: number[];
}

export const START_POSITION: ScanPosition = { cursors: [null], counts: [] };
const MAX_PAGES = 1000;
const key = (rootId: string) => `mediarr.recovery.video.position.${rootId}`;

export function scanRange(position: ScanPosition, currentCount: number): { page: number; from: number; to: number } {
  const before = position.counts.reduce((sum, count) => sum + count, 0);
  return { page: position.cursors.length, from: before + 1, to: before + Math.max(0, currentCount) };
}

export function nextPosition(position: ScanPosition, cursor: string, currentCount: number): ScanPosition {
  if (position.cursors.length >= MAX_PAGES) return position;
  return { cursors: [...position.cursors, cursor], counts: [...position.counts, Math.max(0, currentCount)] };
}

export function previousPosition(position: ScanPosition): ScanPosition {
  if (position.cursors.length <= 1) return START_POSITION;
  return { cursors: position.cursors.slice(0, -1), counts: position.counts.slice(0, -1) };
}

export function parseScanPosition(raw: string | null): ScanPosition {
  if (!raw) return START_POSITION;
  try {
    const value = JSON.parse(raw) as { cursors?: unknown; counts?: unknown };
    const cursors = value.cursors;
    const counts = value.counts;
    if (
      !Array.isArray(cursors) ||
      !Array.isArray(counts) ||
      cursors.length < 1 ||
      cursors.length > MAX_PAGES ||
      cursors[0] !== null ||
      counts.length !== cursors.length - 1 ||
      !cursors.slice(1).every((cursor) => typeof cursor === "string" && cursor.length > 0 && cursor.length <= 4096) ||
      !counts.every((count) => Number.isInteger(count) && count >= 0)
    )
      return START_POSITION;
    return { cursors: cursors as (string | null)[], counts: counts as number[] };
  } catch {
    return START_POSITION;
  }
}

export function readScanPosition(rootId: string): ScanPosition {
  if (!rootId) return START_POSITION;
  try {
    return parseScanPosition(localStorage.getItem(key(rootId)));
  } catch {
    return START_POSITION;
  }
}

export function writeScanPosition(rootId: string, position: ScanPosition): void {
  if (!rootId) return;
  try {
    if (position.cursors.length <= 1) localStorage.removeItem(key(rootId));
    else localStorage.setItem(key(rootId), JSON.stringify(position));
  } catch {
    return;
  }
}
