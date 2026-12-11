import { describe, expect, it } from "vitest";
import {
  artistAlbumUpgradeStatusQuerySchema,
  artistAlbumUpgradeStatusSchema,
} from "./music-album-upgrade-status.js";

const artistId = "00000000-0000-4000-8000-000000000001";
const albumId = "00000000-0000-4000-8000-000000000002";
const representationId = "00000000-0000-4000-8000-000000000003";
const album = {
  albumId,
  title: "Recorded album",
  upgrades: [{ representationId, slotLabel: "Lossless", belowGoalTracks: 1 }],
  lastSearch: { at: "2026-11-07T10:00:00.000Z", results: 0, outcome: "cancelled" },
};
const page = { artistId, albums: [album], offset: 0, limit: 25, total: 1 };

describe("bounded positive album upgrade-status evidence", () => {
  it("accepts positive evidence, unknown/no-positive-evidence albums and past-end pages", () => {
    expect(artistAlbumUpgradeStatusSchema.parse(page)).toEqual(page);
    expect(artistAlbumUpgradeStatusSchema.safeParse({ ...page, albums: [{ ...album, upgrades: [], lastSearch: null }] }).success).toBe(true);
    expect(artistAlbumUpgradeStatusSchema.safeParse({ ...page, albums: [], offset: 10 }).success).toBe(true);
    expect(artistAlbumUpgradeStatusSchema.safeParse({ ...page, albums: [], total: 0 }).success).toBe(true);
  });

  it.each([
    { ...page, albums: [album, album], total: 2 },
    { ...page, albums: [{ ...album, upgrades: [...album.upgrades, ...album.upgrades] }] },
    { ...page, albums: [album, { ...album, albumId: "00000000-0000-4000-8000-000000000004" }], total: 2 },
    { ...page, albums: [{ ...album, upgrades: [{ ...album.upgrades[0], belowGoalTracks: 0 }] }] },
    { ...page, albums: [{ ...album, upgrades: [{ ...album.upgrades[0], belowGoalTracks: 1.5 }] }] },
    { ...page, albums: [{ ...album, lastSearch: { ...album.lastSearch, at: "yesterday" } }] },
    { ...page, albums: [{ ...album, lastSearch: { ...album.lastSearch, results: -1 } }] },
    { ...page, albums: [{ ...album, lastSearch: { ...album.lastSearch, outcome: "unknown" } }] },
    { ...page, albums: [], total: 1 },
    { ...page, total: 2 },
    { ...page, limit: 26 },
    { ...page, offset: -1 },
    { ...page, artistId: "not-an-artist-id" },
  ])("rejects ambiguous or incoherent evidence %#", (invalid) => {
    expect(artistAlbumUpgradeStatusSchema.safeParse(invalid).success).toBe(false);
  });

  it("defaults to 25 albums and bounds both query inputs", () => {
    expect(artistAlbumUpgradeStatusQuerySchema.parse({})).toEqual({ offset: 0, limit: 25 });
    expect(artistAlbumUpgradeStatusQuerySchema.parse({ offset: "25", limit: "1" })).toEqual({ offset: 25, limit: 1 });
    for (const invalid of [{ limit: "26" }, { limit: "0" }, { offset: "-1" }, { offset: "1.5" }, { offset: "1000001" }])
      expect(artistAlbumUpgradeStatusQuerySchema.safeParse(invalid).success).toBe(false);
  });
});
