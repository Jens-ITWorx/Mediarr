/** Hide only an explicit stored preference. Parent suppression and corrupt/unknown state stay visible. */
export function artistReleaseVisibility<T extends { identityId: string }>(
  albums: readonly T[],
  monitoring: ReadonlyMap<string, { stored: boolean } | null>,
  includeUnfollowed: boolean,
  pinnedIds: ReadonlySet<string> = new Set()
): { visible: T[]; hiddenCount: number; unfollowedCount: number; keptUnfollowedCount: number } {
  let unfollowedCount = 0, keptUnfollowedCount = 0;
  const visible = albums.filter(album => {
    if (monitoring.get(album.identityId)?.stored !== false) return true;
    unfollowedCount++;
    if (includeUnfollowed) return true;
    if (pinnedIds.has(album.identityId)) { keptUnfollowedCount++; return true; }
    return false;
  });
  return { visible, hiddenCount: albums.length - visible.length, unfollowedCount, keptUnfollowedCount };
}
