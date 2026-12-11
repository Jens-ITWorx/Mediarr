/** Default-edition presence is independent of legacy mappings across every edition. */
export function missingFollowedAlbums<T extends { identityId: string; defaultTrackCount?: unknown; presentDefaultTrackCount?: unknown }>(
  albums: readonly T[],
  monitoring: ReadonlyMap<string, { effective: boolean } | null>
): T[] {
  return albums.filter(album => monitoring.get(album.identityId)?.effective === true &&
    typeof album.defaultTrackCount === "number" && Number.isSafeInteger(album.defaultTrackCount) && album.defaultTrackCount > 0 &&
    album.presentDefaultTrackCount === 0);
}
