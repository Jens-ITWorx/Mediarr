import { describe, expect, it } from "vitest";
import { missingFollowedAlbums } from "./music-album-presence.js";

describe("followed album presence", () => {
  it("uses present default-edition tracks, never legacy cross-edition mappings", () => {
    const albums = [
      { identityId: "missing", defaultTrackCount: 2, presentDefaultTrackCount: 0, fileCount: 20 },
      { identityId: "partial", defaultTrackCount: 2, presentDefaultTrackCount: 1, fileCount: 0 },
      { identityId: "complete", defaultTrackCount: 2, presentDefaultTrackCount: 2, fileCount: 0 },
    ];
    const monitoring = new Map(albums.map(album => [album.identityId, { effective: true }]));
    expect(missingFollowedAlbums(albums, monitoring)).toEqual([albums[0]]);
  });
  it("does not invent availability or following from missing, corrupt or parent-paused evidence", () => {
    const invalid = [undefined, null, "2", 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1];
    const albums = invalid.map((defaultTrackCount, index) => ({ identityId: String(index), defaultTrackCount, presentDefaultTrackCount: 0 }));
    expect(missingFollowedAlbums(albums, new Map(albums.map(album => [album.identityId, { effective: true }])))).toEqual([]);
    const missing = [{ identityId: "paused", defaultTrackCount: 2, presentDefaultTrackCount: 0 }];
    for (const state of [null, { effective: false }]) expect(missingFollowedAlbums(missing, new Map([["paused", state]]))).toEqual([]);
    for (const count of [undefined, null, "0", -1, NaN]) {
      expect(missingFollowedAlbums([{ ...missing[0]!, presentDefaultTrackCount: count }], new Map([["paused", { effective: true }]]))).toEqual([]);
    }
  });
});
