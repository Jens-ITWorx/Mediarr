import { describe, expect, it } from "vitest";
import { readArtistAlbumUpgrades } from "./music-album-upgrade-status.js";

const artistId = "11111111-1111-4111-8111-111111111111";
const albumId = "22222222-2222-4222-8222-222222222222";
const evidence = () => ({ artistId, offset: 0, limit: 25, total: 1, albums: [{
  albumId, title: "Fixture", upgrades: [], lastSearch: null,
}] });

describe("artist album upgrade receipt", () => {
  it("preserves no-positive-evidence rather than manufacturing a satisfied quality state", () => {
    expect(readArtistAlbumUpgrades(evidence(), artistId, 0).albums[0]).toMatchObject({ upgrades: [], lastSearch: null });
  });
  it("rejects a well-formed receipt for another actor-visible resource or requested page", () => {
    expect(() => readArtistAlbumUpgrades(evidence(), albumId, 0)).toThrow();
    expect(() => readArtistAlbumUpgrades(evidence(), artistId, 25)).toThrow();
    expect(() => readArtistAlbumUpgrades({ ...evidence(), limit: 1 }, artistId, 0)).toThrow();
  });
  it("does not turn malformed evidence or search history into a healthy album", () => {
    const row = evidence().albums[0]!;
    for (const broken of [
      { ...row, upgrades: [{ representationId: albumId, slotLabel: "Archive", belowGoalTracks: 0 }] },
      { ...row, lastSearch: { at: "unknown", results: 0, outcome: "completed" } },
      { ...row, lastSearch: { at: "2026-11-07T12:00:00Z", results: 0, outcome: "unknown" } },
    ]) expect(() => readArtistAlbumUpgrades({ ...evidence(), albums: [broken] }, artistId, 0)).toThrow();
    expect(() => readArtistAlbumUpgrades({ ...evidence(), albums: [row, row] }, artistId, 0)).toThrow();
  });
});
