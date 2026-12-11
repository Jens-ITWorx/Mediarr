import { expect, it, vi } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { MusicBrainzProvider } from "./musicbrainz.js";

const group = "11111111-1111-4111-8111-111111111111";
const release = "22222222-2222-4222-8222-222222222222";
const complete = [
  {
    position: 1,
    "track-count": 2,
    tracks: [
      { position: 1, title: "First", length: 180_000 },
      { position: 2, title: "Second", length: 200_000 },
    ],
  },
];
function fixture(media: unknown, releaseGroup: unknown = { id: group }) {
  const request = vi.fn<HttpRequester["request"]>(async (url, options) => {
    options?.signal?.throwIfAborted();
    const value = new URL(String(url)).pathname.endsWith("/release")
      ? { releases: [{ id: release, title: "Selected", date: "2001" }] }
      : { id: release, title: "Selected", date: "2001-09", "release-group": releaseGroup, media };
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

it.each([
  [],
  null,
  [{ position: 1, "track-count": 2, tracks: [{ position: 1, title: "Only half" }] }],
  [{ position: 1, tracks: [{ position: 1, title: "Unproven count" }] }],
  [{ position: 2, "track-count": 1, tracks: [{ position: 1, title: "Missing first disc" }] }],
  [
    {
      position: 1,
      "track-count": 2,
      tracks: [
        { position: 1, title: "First" },
        { position: 1, title: "Duplicate position" },
      ],
    },
  ],
  [complete[0], complete[0]],
  Array.from({ length: 65 }, (_, index) => ({
    position: index + 1,
    "track-count": 1,
    tracks: [{ position: 1, title: "Track" }],
  })),
  [
    {
      position: 1,
      "track-count": 10001,
      tracks: Array.from({ length: 10001 }, (_, index) => ({
        position: index + 1,
        title: "Track",
      })),
    },
  ],
])(
  "automatic track selection rejects incomplete/ambiguous/overbound edition evidence %#",
  async (media) => {
    await expect(fixture(media).provider.tracksForReleaseGroup(group)).rejects.toThrow(
      /complete track list/
    );
  }
);

it.each([{ id: release }, { id: "invalid" }, {}])(
  "refuses a contradictory or malformed explicit release-group witness: %j",
  async (releaseGroup) => {
    await expect(
      fixture(complete, releaseGroup).provider.tracksForReleaseGroup(group)
    ).rejects.toThrow(/release-group identity/);
  }
);

it("uses the same complete track proof as explicit selection and preserves edition/date/candidate evidence", async () => {
  const { provider, request } = fixture(complete);
  const automatic = await provider.tracksForReleaseGroup(group);
  const explicit = await provider.releaseTracks(release);
  expect(automatic).toMatchObject({
    releaseMbid: release,
    releaseGroupMbid: group,
    discCount: 1,
    date: "2001-09",
    tracks: explicit.tracks,
  });
  expect(automatic!.candidates).toEqual([
    { releaseMbid: release, title: "Selected", date: "2001", country: null, status: null },
  ]);
  expect(request.mock.calls[1]![0].toString()).toContain("inc=media+recordings+release-groups");
});

it.each([
  {},
  { title: "Bad\u0000title" },
  { title: "x".repeat(1001) },
  { title: {} },
  { title: "Track", recording: { id: "invalid" } },
  { title: "Track", recording: [] },
  { title: "Track", length: "180000" },
  { title: "Track", length: -1000 },
  { title: "Track", length: 1.5 },
])("complete positions do not authorize malformed track metadata %#", async (track) => {
  const { provider } = fixture([
    { position: 1, "track-count": 1, tracks: [{ position: 1, ...track }] },
  ]);
  await expect(provider.tracksForReleaseGroup(group)).rejects.toThrow(
    /display text|recording identity|recording evidence|duration/
  );
  await expect(provider.releaseTracks(release)).rejects.toThrow(
    /display text|recording identity|recording evidence|duration/
  );
});

it("retains known recording title/duration fallbacks without fabricating a track name", async () => {
  const { provider } = fixture([
    {
      position: 1,
      "track-count": 1,
      tracks: [
        { position: 1, recording: { id: release, title: "Recording title", length: 123456 } },
      ],
    },
  ]);
  expect((await provider.tracksForReleaseGroup(group))!.tracks).toEqual([
    {
      disc: 1,
      track: 1,
      title: "Recording title",
      recordingId: release,
      durationSeconds: 123,
      artistCredits: null,
    },
  ]);
});
