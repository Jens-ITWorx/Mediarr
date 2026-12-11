import { describe, expect, it } from "vitest";
import { albumBulkMonitoringChanges } from "./music-album-bulk.js";

const row = (id: string, album: boolean, artist: boolean, artistId: string | null = "artist-1") => ({
  identityId: id,
  title: `Album ${id}`,
  ...(artistId ? { artistId } : {}),
  monitored: album,
  monitoring: { album, artist, effective: album && artist },
});

describe("OM013 bulk album follow", () => {
  it("builds guarded changes only for albums not yet in the target state", () => {
    const result = albumBulkMonitoringChanges([row("a", false, true), row("b", true, true), row("c", false, false)], true);
    expect(result.unchanged).toBe(1);
    expect(result.unknown).toBe(0);
    expect(result.changes).toEqual([
      { albumId: "a", title: "Album a", body: { expectedMonitored: false, expectedArtistId: "artist-1", expectedArtistMonitored: true, monitored: true } },
      { albumId: "c", title: "Album c", body: { expectedMonitored: false, expectedArtistId: "artist-1", expectedArtistMonitored: false, monitored: true } },
    ]);
  });
  it("skips albums whose monitoring or artist is unknown", () => {
    const result = albumBulkMonitoringChanges(
      [row("a", true, true, null), { identityId: "b", title: "B", artistId: "x", monitored: true, monitoring: null }],
      false
    );
    expect(result).toEqual({ changes: [], unchanged: 0, unknown: 2 });
  });
});
