import { createAlbumMonitoringChange, resolveMusicAlbumMonitoring } from "./music-monitoring.js";

export interface BulkAlbumRow {
  identityId: string;
  title: string;
  artistId?: string;
  monitored: unknown;
  monitoring?: unknown;
}

export interface BulkAlbumChange {
  albumId: string;
  title: string;
  body: NonNullable<ReturnType<typeof createAlbumMonitoringChange>>;
}

/**
 * OM013: the guarded per-album changes for a bulk Follow/Unfollow. Each carries the state the
 * list showed (expected preference, artist and artist preference) so the server refuses a
 * change made on stale information; albums already in the target state are left out, and an
 * album whose monitoring or artist is unknown is counted as skipped instead of guessed.
 */
export function albumBulkMonitoringChanges(
  albums: readonly BulkAlbumRow[],
  monitored: boolean
): { changes: BulkAlbumChange[]; unchanged: number; unknown: number } {
  const changes: BulkAlbumChange[] = [];
  let unchanged = 0;
  let unknown = 0;
  for (const album of albums) {
    const view = resolveMusicAlbumMonitoring(album.monitored, album.monitoring);
    if (!view || !album.artistId) {
      unknown += 1;
      continue;
    }
    const body = createAlbumMonitoringChange(view, album.artistId, monitored);
    if (!body) {
      unchanged += 1;
      continue;
    }
    changes.push({ albumId: album.identityId, title: album.title, body });
  }
  return { changes, unchanged, unknown };
}
