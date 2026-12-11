/**
 * OM006 — duplicates per album. The recording-level duplicate groups are folded into album
 * pairs (two releases sharing recordings), and a side-by-side comparison proposes which copy to
 * keep. The proposal is advice only: nothing is removed from here.
 */
export interface DuplicateRelease {
  albumId: string;
  artistId: string;
  albumTitle: string;
  albumType: string;
  releaseYear: number | null;
}

export interface AlbumDuplicatePair {
  key: string;
  left: DuplicateRelease;
  right: DuplicateRelease;
  artistName: string;
  /** recordings both releases hold */
  shared: number;
}

/** Album first, then by year, then title: the left column is the usual keeper. */
function releaseOrder(a: DuplicateRelease, b: DuplicateRelease): number {
  return (
    Number(b.albumType === "album") - Number(a.albumType === "album") ||
    (a.releaseYear ?? 9999) - (b.releaseYear ?? 9999) ||
    a.albumTitle.localeCompare(b.albumTitle) ||
    a.albumId.localeCompare(b.albumId)
  );
}

export function albumDuplicatePairs(
  groups: readonly { artistName: string; releases: readonly DuplicateRelease[] }[]
): AlbumDuplicatePair[] {
  const pairs = new Map<string, AlbumDuplicatePair>();
  for (const group of groups) {
    const releases = [...new Map(group.releases.map((release) => [release.albumId, release])).values()].sort(releaseOrder);
    for (let i = 0; i < releases.length; i += 1)
      for (let j = i + 1; j < releases.length; j += 1) {
        const left = releases[i]!;
        const right = releases[j]!;
        const key = `${left.albumId}:${right.albumId}`;
        const pair = pairs.get(key);
        if (pair) pair.shared += 1;
        else pairs.set(key, { key, left, right, artistName: group.artistName, shared: 1 });
      }
  }
  return [...pairs.values()].sort(
    (a, b) =>
      b.shared - a.shared ||
      a.artistName.localeCompare(b.artistName) ||
      a.left.albumTitle.localeCompare(b.left.albumTitle)
  );
}

export interface ComparisonSide {
  albumType: string;
  trackCount: number;
  fileCount: number;
  formats: { format: string; count: number }[];
  averageBitrate: { bps: number; estimated: boolean; files: number } | null;
}

const LOSSLESS = new Set(["flac", "alac", "wav", "aiff", "aif", "ape", "wv", "wavpack", "pcm_s16le", "pcm_s24le"]);

/** Share of the side's files in a lossless format; null when the side has no files. */
export function losslessShare(side: Pick<ComparisonSide, "formats" | "fileCount">): number | null {
  if (side.fileCount <= 0) return null;
  const lossless = side.formats
    .filter((entry) => LOSSLESS.has(entry.format.toLowerCase()))
    .reduce((sum, entry) => sum + entry.count, 0);
  return lossless / side.fileCount;
}

export type KeepReason = "lossless" | "bitrate" | "complete" | "album";

/**
 * Which side to keep, with the deciding reason. Lossless beats lossy, then the higher average
 * bitrate (>10% apart), then the more complete copy, then a regular album over a single or
 * compilation. Null when the evidence does not separate them: that stays the operator's call.
 */
export function keepProposal(
  left: ComparisonSide,
  right: ComparisonSide
): { keep: "left" | "right"; reason: KeepReason } | null {
  const ll = losslessShare(left);
  const rl = losslessShare(right);
  if (ll !== null && rl !== null && Math.abs(ll - rl) >= 0.5)
    return { keep: ll > rl ? "left" : "right", reason: "lossless" };
  const lb = left.averageBitrate?.bps ?? null;
  const rb = right.averageBitrate?.bps ?? null;
  if (lb !== null && rb !== null && Math.max(lb, rb) > Math.min(lb, rb) * 1.1)
    return { keep: lb > rb ? "left" : "right", reason: "bitrate" };
  const lc = left.trackCount > 0 ? left.fileCount / left.trackCount : null;
  const rc = right.trackCount > 0 ? right.fileCount / right.trackCount : null;
  if (lc !== null && rc !== null && lc !== rc) return { keep: lc > rc ? "left" : "right", reason: "complete" };
  const la = left.albumType === "album";
  const ra = right.albumType === "album";
  if (la !== ra) return { keep: la ? "left" : "right", reason: "album" };
  return null;
}
