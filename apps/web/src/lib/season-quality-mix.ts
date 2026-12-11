/** Counts episode coverage from current recorded mappings, never from release names or disk guesses. */
export interface SeasonQualityFile { id?: string; path: string; import_quality?: string | null; missing_since?: string | null }
export function seasonQualityMix(episodes: readonly { identityId: string; files: readonly SeasonQualityFile[] }[]) {
  const counts = new Map<string, number>();
  let unknownEpisodes = 0, missingEpisodes = 0, currentEpisodes = 0;
  for (const episode of new Map(episodes.map(episode => [episode.identityId, episode])).values()) {
    const current = episode.files.filter(file => file.missing_since == null);
    if (!current.length) { missingEpisodes++; continue; }
    currentEpisodes++;
    const qualities = new Set<string>();
    let unknown = false;
    for (const file of current) {
      const quality = file.import_quality?.trim();
      if (!quality || quality === "Unknown") unknown = true;
      else qualities.add(quality);
    }
    for (const quality of qualities) counts.set(quality, (counts.get(quality) ?? 0) + 1);
    if (unknown) unknownEpisodes++;
  }
  return { qualities: [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([quality, episodes]) => ({ quality, episodes })), unknownEpisodes, missingEpisodes, currentEpisodes, mixed: counts.size > 1 };
}
