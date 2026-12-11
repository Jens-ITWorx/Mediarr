import { expect, it, vi } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { MusicBrainzProvider } from "./musicbrainz.js";

const release = "22222222-2222-4222-8222-222222222222";
const group = "11111111-1111-4111-8111-111111111111";
const singer = "33333333-3333-4333-8333-333333333333";
function fixture(credits: unknown, releaseCredits: unknown = [{ name: "Various Artists" }]) {
  const request = vi.fn<HttpRequester["request"]>(async (url) => {
    const value = {
      id: release,
      "release-group": { id: group },
      "artist-credit": releaseCredits,
      media: [
        {
          position: 1,
          "track-count": 1,
          tracks: [
            {
              position: 1,
              title: "Track",
              "artist-credit": credits,
              recording: { "artist-credit": [{ name: "Recording artist" }] },
            },
          ],
        },
      ],
    };
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    };
  });
  return { provider: new MusicBrainzProvider({ request }), request };
}

it("retains ordered release-specific credits rather than library ownership or recording credits", async () => {
  const { provider, request } = fixture([
    { name: "Singer One", joinphrase: " & ", artist: { id: singer, name: "Canonical singer" } },
    { name: "Guest Two" },
  ]);
  const result = await provider.releaseTracks(release);
  expect(result.artistCredits).toEqual([
    { name: "Various Artists", joinphrase: "", artistMbid: null },
  ]);
  expect(result.tracks[0]?.artistCredits).toEqual([
    { name: "Singer One", joinphrase: " & ", artistMbid: singer },
    { name: "Guest Two", joinphrase: "", artistMbid: null },
  ]);
  expect(new URL(String(request.mock.calls[0]?.[0])).searchParams.get("inc")).toContain(
    "artist-credits"
  );
});

it("does not substitute recording credits when exact track credits are absent", async () => {
  expect(
    (await fixture(undefined).provider.releaseTracks(release)).tracks[0]?.artistCredits
  ).toBeNull();
});

it.each(
  [
    [],
    [{ name: "" }],
    [{ name: "Bad\u0000" }],
    [{ name: "Artist", artist: { id: "bad" } }],
    [{ name: "Artist", joinphrase: "x".repeat(1001) }],
    Array.from({ length: 33 }, () => ({ name: "A" })),
  ].map((credits) => [credits])
)("rejects malformed or unbounded release credit evidence %#", async (credits) => {
  await expect(fixture(credits).provider.releaseTracks(release)).rejects.toThrow(/credit/i);
});
