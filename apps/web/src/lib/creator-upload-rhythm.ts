/** OM122: uploads per week over the last thirteen weeks (about three months), oldest week first. */
export const RHYTHM_WEEKS = 13;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface UploadRhythm {
  weeks: number[];
  total: number;
  /** Media with a publish date at all; without dates the chart says it cannot know. */
  dated: number;
}

export function uploadRhythm(
  publishedAt: readonly (string | null | undefined)[],
  nowMs: number,
  weeks = RHYTHM_WEEKS
): UploadRhythm {
  const counts = new Array<number>(weeks).fill(0);
  let dated = 0;
  for (const value of publishedAt) {
    if (!value) continue;
    const at = Date.parse(value);
    if (!Number.isFinite(at)) continue;
    dated++;
    const age = nowMs - at;
    if (age < 0) continue;
    const weekAgo = Math.floor(age / WEEK_MS);
    if (weekAgo >= weeks) continue;
    counts[weeks - 1 - weekAgo]! += 1;
  }
  return { weeks: counts, total: counts.reduce((sum, n) => sum + n, 0), dated };
}
