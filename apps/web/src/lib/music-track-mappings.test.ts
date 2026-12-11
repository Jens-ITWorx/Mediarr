import { describe, expect, it } from "vitest";
import {
  findMusicTrackEdition,
  getInitialMusicTrackEditionId,
  isMusicTrackMappingsSnapshot,
  sortMusicTracks,
  summarizeMusicTrackMappings,
  type MusicTrackMappingsSnapshot,
} from "./music-track-mappings.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const artistId = "22222222-2222-4222-8222-222222222222";

const snapshot: MusicTrackMappingsSnapshot = {
  albumId,
  artistId,
  title: "Synthetic Album",
  editions: [
    {
      id: "edition-default",
      name: null,
      isDefault: true,
      discCount: 2,
      tracks: [
        {
          id: "track-2",
          discNumber: 2,
          trackNumber: 1,
          title: "Second disc",
          monitored: true,
          mappedFileCount: 2,
        },
        {
          id: "track-1",
          discNumber: 1,
          trackNumber: 1,
          title: "First disc",
          monitored: false,
          mappedFileCount: 1,
        },
        {
          id: "track-3",
          discNumber: 2,
          trackNumber: 2,
          title: "Unmapped track",
          monitored: true,
          mappedFileCount: 0,
        },
      ],
    },
    {
      id: "edition-other",
      name: "Bonus edition",
      isDefault: false,
      discCount: 1,
      tracks: [],
    },
  ],
};

describe("Music track mapping snapshots", () => {
  it("validates the requested album and artist with unique IDs and bounded mapping counts", () => {
    expect(isMusicTrackMappingsSnapshot(snapshot, albumId, artistId)).toBe(true);
    expect(
      isMusicTrackMappingsSnapshot(
        { ...snapshot, albumId: "33333333-3333-4333-8333-333333333333" },
        albumId,
        artistId
      )
    ).toBe(false);
    expect(
      isMusicTrackMappingsSnapshot(
        { ...snapshot, artistId: "33333333-3333-4333-8333-333333333333" },
        albumId,
        artistId
      )
    ).toBe(false);
    expect(
      isMusicTrackMappingsSnapshot({ ...snapshot, albumId: "not-a-uuid" }, albumId, artistId)
    ).toBe(false);
  });

  it("rejects duplicate identities and malformed or negative values", () => {
    const duplicateEdition = {
      ...snapshot,
      editions: [snapshot.editions[0]!, snapshot.editions[0]!],
    };
    const duplicateTrack = {
      ...snapshot,
      editions: [
        {
          ...snapshot.editions[0]!,
          tracks: [snapshot.editions[0]!.tracks[0]!, snapshot.editions[0]!.tracks[0]!],
        },
      ],
    };
    const negativeMapping = {
      ...snapshot,
      editions: snapshot.editions.map((edition, index) =>
        index === 0
          ? {
              ...edition,
              tracks: edition.tracks.map((track, trackIndex) =>
                trackIndex === 0 ? { ...track, mappedFileCount: -1 } : track
              ),
            }
          : edition
      ),
    };
    const fractionalPosition = {
      ...snapshot,
      editions: snapshot.editions.map((edition, index) =>
        index === 0
          ? {
              ...edition,
              tracks: edition.tracks.map((track, trackIndex) =>
                trackIndex === 0 ? { ...track, trackNumber: 1.5 } : track
              ),
            }
          : edition
      ),
    };
    const negativeDiscCount = {
      ...snapshot,
      editions: snapshot.editions.map((edition, index) =>
        index === 0 ? { ...edition, discCount: -1 } : edition
      ),
    };

    for (const invalid of [
      duplicateEdition,
      duplicateTrack,
      negativeMapping,
      fractionalPosition,
      negativeDiscCount,
    ]) {
      expect(isMusicTrackMappingsSnapshot(invalid, albumId, artistId)).toBe(false);
    }
  });

  it("selects a default only when exactly one exists and never chooses the first edition implicitly", () => {
    expect(getInitialMusicTrackEditionId(snapshot)).toBe("edition-default");
    const noDefault: MusicTrackMappingsSnapshot = {
      ...snapshot,
      editions: snapshot.editions.map((edition) => ({ ...edition, isDefault: false })),
    };
    const multipleDefaults: MusicTrackMappingsSnapshot = {
      ...snapshot,
      editions: snapshot.editions.map((edition) => ({ ...edition, isDefault: true })),
    };
    expect(getInitialMusicTrackEditionId(noDefault)).toBeNull();
    expect(isMusicTrackMappingsSnapshot(multipleDefaults, albumId, artistId)).toBe(true);
    expect(getInitialMusicTrackEditionId(multipleDefaults)).toBeNull();
    expect(getInitialMusicTrackEditionId({ ...noDefault, editions: [] })).toBeNull();
    expect(findMusicTrackEdition(snapshot, "edition-other")?.name).toBe("Bonus edition");
    expect(findMusicTrackEdition(snapshot, "missing")).toBeNull();
  });

  it("summarizes mapped tracks separately from mapped-file links and leaves zero-track editions unresolved", () => {
    const summary = summarizeMusicTrackMappings(snapshot.editions[0]!.tracks);
    expect(summary).toEqual({
      trackCount: 3,
      mappedTrackCount: 2,
      unmappedTrackCount: 1,
      mappedFileCount: 3,
      fullyMapped: false,
    });
    const empty = summarizeMusicTrackMappings([]);
    expect(empty).toEqual({
      trackCount: 0,
      mappedTrackCount: 0,
      unmappedTrackCount: 0,
      mappedFileCount: 0,
      fullyMapped: false,
    });
  });

  it("sorts tracks by disc and track position without mutating the snapshot", () => {
    const tracks = snapshot.editions[0]!.tracks;
    expect(sortMusicTracks(tracks).map((track) => track.id)).toEqual([
      "track-1",
      "track-2",
      "track-3",
    ]);
    expect(tracks.map((track) => track.id)).toEqual(["track-2", "track-1", "track-3"]);
  });
});
