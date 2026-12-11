import { afterEach, expect, it, vi } from "vitest";
import { type AudiobookDesiredSettingsReview } from "@mediarr/contracts";
import {
  audiobookDesiredSettingsPath,
  audiobookDesiredSettingsQuery,
  assertAudiobookDesiredPersistence,
  assertAudiobookDesiredReviewMatches,
  expectedAudiobookDesiredAssignment,
  parseAudiobookDesiredAcknowledgement,
  parseAudiobookDesiredSettingsReview,
  putAudiobookDesiredSettings,
  type AudiobookDesiredSettingsSelection,
} from "./audiobook-desired-settings.js";

const editionId = "00000000-0000-4000-8000-000000000001";
const rootId = "00000000-0000-4000-8000-000000000002";
const sha = (letter: string) => letter.repeat(64);
const current: AudiobookDesiredSettingsSelection = {
  qualityProfile: { kind: "current" },
  rootFolder: { kind: "current" },
  audioTarget: { kind: "current" },
};
const selected: AudiobookDesiredSettingsSelection = {
  ...current,
  rootFolder: { kind: "value", value: rootId },
};
function review(): AudiobookDesiredSettingsReview {
  const assignment = { qualityProfileId: null, rootFolderId: null, audioTarget: null };
  return {
    editionId,
    snapshot: {
      editionId,
      source: "legacy",
      sequence: 0,
      createdAt: null,
      updatedAt: null,
      revision: sha("a"),
      assignment,
    },
    assignment: { ...assignment, rootFolderId: rootId },
    editable: true,
    reason: null,
    resolvedProfileId: rootId,
    audioPolicy: { version: 1, target: { version: 1, tier: "lossless", codec: "flac" } },
    libraryRoot: "/audio/selected",
    rootOptions: [{ id: rootId, label: "Selected", path: "/audio/selected" }],
    rootOptionsTruncated: false,
    revision: sha("b"),
    policyRevision: sha("c"),
    rootRevision: sha("d"),
  };
}
function acknowledgement(): AudiobookDesiredSettingsReview {
  const value = review();
  return {
    ...value,
    revision: sha("e"),
    snapshot: {
      editionId,
      source: "desired",
      sequence: 1,
      createdAt: "2026-10-18T15:00:00.000Z",
      updatedAt: "2026-10-18T15:00:00.000Z",
      revision: sha("f"),
      assignment: value.assignment,
    },
  };
}
afterEach(() => vi.unstubAllGlobals());

it("keeps current and explicit defaults distinct without transmitting client paths", () => {
  expect(audiobookDesiredSettingsQuery(current)).toBe("");
  expect(
    audiobookDesiredSettingsQuery({
      qualityProfile: { kind: "default" },
      rootFolder: { kind: "default" },
      audioTarget: { kind: "default" },
    })
  ).toBe("?qualityProfileId=default&rootFolderId=default&audioTarget=default");
  expect(new URLSearchParams(audiobookDesiredSettingsQuery(selected)).get("rootFolderId")).toBe(
    rootId
  );
  expect(expectedAudiobookDesiredAssignment(review().snapshot, selected)).toEqual(
    review().assignment
  );
  expect(() => audiobookDesiredSettingsPath("../escape")).toThrow();
});
it("accepts candidate-bound review hashes distinct from the stored source hash", () => {
  expect(parseAudiobookDesiredSettingsReview(review(), editionId)).toEqual(review());
  expect(() =>
    assertAudiobookDesiredReviewMatches(review(), review().snapshot, selected)
  ).not.toThrow();
  expect(() => assertAudiobookDesiredReviewMatches(review(), review().snapshot, current)).toThrow();
  expect(() =>
    assertAudiobookDesiredReviewMatches(
      review(),
      { ...review().snapshot, revision: sha("e") },
      selected
    )
  ).toThrow();
});
it("refuses wrong Edition, malformed roots and mismatched technical goals", () => {
  expect(() => parseAudiobookDesiredSettingsReview(review(), rootId)).toThrow();
  expect(() =>
    parseAudiobookDesiredSettingsReview(
      { ...review(), rootOptions: [{ id: rootId, path: "/audio", label: "x".repeat(65) }] },
      editionId
    )
  ).toThrow();
  expect(() =>
    parseAudiobookDesiredSettingsReview(
      {
        ...review(),
        assignment: {
          ...review().assignment,
          audioTarget: { version: 1, tier: "lossy", codec: "aac" },
        },
      },
      editionId
    )
  ).toThrow();
});
it("requires monotonic persisted acknowledgement and preserves a genuine no-op", () => {
  expect(
    parseAudiobookDesiredAcknowledgement(acknowledgement(), editionId, review(), selected)
  ).toEqual(acknowledgement());
  expect(() =>
    parseAudiobookDesiredAcknowledgement(
      { ...acknowledgement(), snapshot: { ...acknowledgement().snapshot, sequence: 2 } },
      editionId,
      review(),
      selected
    )
  ).toThrow();
  expect(
    parseAudiobookDesiredAcknowledgement(acknowledgement(), editionId, acknowledgement(), current)
  ).toEqual(acknowledgement());
  expect(() =>
    parseAudiobookDesiredAcknowledgement(
      { ...acknowledgement(), rootRevision: sha("a") },
      editionId,
      review(),
      selected
    )
  ).toThrow();
  expect(() =>
    assertAudiobookDesiredPersistence(
      { ...acknowledgement(), revision: sha("a") },
      acknowledgement()
    )
  ).toThrow();
  expect(() =>
    assertAudiobookDesiredPersistence(acknowledgement(), acknowledgement())
  ).not.toThrow();
});
it.each([202, 204, 403, 409, 503])("never treats HTTP %s as a confirmed save", async (status) => {
  const request = vi.fn(async () => new Response(null, { status }));
  vi.stubGlobal("fetch", request);
  await expect(putAudiobookDesiredSettings(editionId, review(), selected)).rejects.toThrow(
    `HTTP ${status}`
  );
  expect(request).toHaveBeenCalledTimes(1);
});
it("sends exactly one strict CAS write and rejects malformed HTTP 200 acknowledgement", async () => {
  const request = vi.fn(async () => Response.json(acknowledgement()));
  vi.stubGlobal("fetch", request);
  expect(await putAudiobookDesiredSettings(editionId, review(), selected)).toEqual(
    acknowledgement()
  );
  const [url, options] = request.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(`/api/v1/audiobooks/${editionId}/desired-assignment`);
  expect(options.credentials).toBe("same-origin");
  expect(JSON.parse(options.body as string)).toEqual({
    assignment: review().assignment,
    expectedRevision: sha("b"),
    expectedPolicyRevision: sha("c"),
    expectedRootRevision: sha("d"),
  });
  request.mockImplementation(async () => Response.json({ saved: true } as never));
  await expect(putAudiobookDesiredSettings(editionId, review(), selected)).rejects.toThrow();
});
