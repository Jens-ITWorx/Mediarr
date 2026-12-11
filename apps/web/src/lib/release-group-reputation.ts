/**
 * FE061: release groups that keep failing. The group is read from the scene-style tail of a release
 * title ("Title.2024.1080p.WEB-DL-GROUP"); a title without a clear group is never attributed to one.
 * Only failed downloads count; operator-added blocks are a preference, not evidence of a bad group.
 */
export function releaseGroupFromTitle(title: string): string | null {
  const base = title.trim().replace(/\.(mkv|mp4|avi|m4b|mp3|flac|epub|cbz|cbr|nzb|torrent)$/i, "").replace(/\s*\[[^\]]*\]\s*$/, "");
  const match = /-([A-Za-z0-9]{2,20})$/.exec(base);
  if (!match) return null;
  const group = match[1]!;
  // common quality/source tails that are not group names
  if (/^(DL|WEB|HD|SD|\d+p|x26[45]|h26[45]|HEVC|AAC|DTS|AC3)$/i.test(group)) return null;
  return group;
}

export interface GroupFailure { group: string; failures: number; }

export function failingReleaseGroups(
  entries: readonly { source: "failed_grab" | "manual"; releaseTitle: string }[],
  minimum = 2
): GroupFailure[] {
  const counts = new Map<string, { group: string; failures: number }>();
  for (const entry of entries) {
    if (entry.source !== "failed_grab") continue;
    const group = releaseGroupFromTitle(entry.releaseTitle);
    if (!group) continue;
    const key = group.toLowerCase();
    const row = counts.get(key) ?? { group, failures: 0 };
    row.failures += 1;
    counts.set(key, row);
  }
  return [...counts.values()]
    .filter((row) => row.failures >= minimum)
    .sort((a, b) => b.failures - a.failures || a.group.localeCompare(b.group));
}
