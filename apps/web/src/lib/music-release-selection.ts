export const MUSIC_RELEASE_TYPES = ["album", "ep", "single", "live", "compilation"] as const;
export type MusicReleaseType = typeof MUSIC_RELEASE_TYPES[number];
interface SelectableRelease { mbid: string; albumType: MusicReleaseType; inLibrary: boolean }

/** Only known, explicitly selected releases enter Add; a type never implies an unseen page. */
export function preselectMusicReleases(
  selected: ReadonlySet<string>, fresh: readonly SelectableRelease[], types: ReadonlySet<MusicReleaseType>
): Set<string> {
  return new Set([...selected, ...fresh.filter(group => !group.inLibrary && types.has(group.albumType)).map(group => group.mbid)]);
}

export function selectMusicReleaseType(
  selected: ReadonlySet<string>, groups: readonly SelectableRelease[], type: MusicReleaseType, enabled: boolean
): Set<string> {
  const next = new Set(selected);
  for (const group of groups) {
    if (group.albumType !== type) continue;
    if (enabled && !group.inLibrary) next.add(group.mbid);
    else next.delete(group.mbid);
  }
  return next;
}
