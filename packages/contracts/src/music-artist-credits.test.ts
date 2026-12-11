import { expect, it } from "vitest";
import {
  musicEditionCreditsSchema,
  musicTrackArtistCreditsSchema,
} from "./music-artist-credits.js";

const mbid = "11111111-1111-4111-8111-111111111111";
const credit = { name: "Artist", joinphrase: "", artistMbid: mbid };
const value = () => ({
  version: 1,
  releaseMbid: mbid,
  releaseGroupMbid: mbid,
  release: [credit],
  tracks: [{ disc: 1, track: 1, title: "Track", recordingId: null, credits: [credit] }],
});
it("accepts bounded ordered credits without making local artist identity claims", () => {
  expect(musicEditionCreditsSchema.parse(value())).toEqual(value());
});
it.each([
  { ...value(), tracks: [...value().tracks, ...value().tracks] },
  { ...value(), releaseMbid: "wrong" },
  { ...value(), release: [{ ...credit, localArtistId: mbid }] },
  { ...value(), release: [{ ...credit, joinphrase: "\u0000" }] },
  { ...value(), release: [{ ...credit, name: "A".repeat(1000), joinphrase: " & " }] },
  {
    ...value(),
    tracks: Array.from({ length: 1100 }, (_, i) => ({
      ...value().tracks[0],
      track: i + 1,
      title: "A".repeat(1000),
    })),
  },
])("rejects ambiguous, private or overbounded edition evidence %#", (input) => {
  expect(musicEditionCreditsSchema.safeParse(input).success).toBe(false);
});
it("does not expose rejected or unknown credits as confirmed evidence", () => {
  for (const status of ["invalid", "unknown"])
    expect(
      musicTrackArtistCreditsSchema.safeParse({ status, release: [credit], track: null }).success
    ).toBe(false);
});
