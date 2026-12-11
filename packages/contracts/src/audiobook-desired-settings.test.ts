import { expect, it } from "vitest";
import {
  AudiobookDesiredSettingsQuerySchema,
  AudiobookDesiredSettingsReviewSchema,
  AudiobookDesiredSettingsWriteSchema,
} from "./audiobook-desired-settings.js";

const id = "00000000-0000-4000-8000-000000000001";
const assignment = { qualityProfileId: null, rootFolderId: null, audioTarget: null };
const revision = "a".repeat(64);

it("keeps omitted query fields omitted and maps explicit defaults to null", () => {
  expect(AudiobookDesiredSettingsQuerySchema.parse({})).toEqual({});
  expect(
    AudiobookDesiredSettingsQuerySchema.parse({
      qualityProfileId: "default",
      rootFolderId: "default",
      audioTarget: "default",
    })
  ).toEqual({ qualityProfileId: null, rootFolderId: null, audioTarget: null });
});

it.each([
  { extra: true },
  { qualityProfileId: "default", rootFolderId: "/media/audio" },
  { audioTarget: "{}" },
  { audioTarget: "x".repeat(257) },
])("rejects open or malformed query values: %j", (query) => {
  expect(AudiobookDesiredSettingsQuerySchema.safeParse(query).success).toBe(false);
});

it("accepts only the closed assignment plus all three compare-and-swap revisions", () => {
  const request = {
    assignment,
    expectedRevision: revision,
    expectedPolicyRevision: revision,
    expectedRootRevision: revision,
  };
  expect(AudiobookDesiredSettingsWriteSchema.parse(request)).toEqual(request);
  expect(AudiobookDesiredSettingsWriteSchema.safeParse({ ...request, extra: true }).success).toBe(
    false
  );
  expect(
    AudiobookDesiredSettingsWriteSchema.safeParse({ ...request, expectedRootRevision: "bad" })
      .success
  ).toBe(false);
});

it("rejects client paths and bounds the server-owned root option projection", () => {
  const review = {
    editionId: id,
    snapshot: {
      editionId: id,
      source: "legacy",
      assignment,
      sequence: 0,
      createdAt: null,
      updatedAt: null,
      revision,
    },
    assignment,
    editable: true,
    reason: null,
    resolvedProfileId: id,
    audioPolicy: { version: 1, target: { version: 1, tier: "lossless", codec: "flac" } },
    libraryRoot: "C:/media/audio",
    rootOptions: [{ id, label: "Audio", path: "C:/media/audio" }],
    rootOptionsTruncated: false,
    revision,
    policyRevision: revision,
    rootRevision: revision,
  };
  expect(AudiobookDesiredSettingsReviewSchema.safeParse(review).success).toBe(true);
  const reasonMessage = { key: "successMessage.desired.audiobookSeparate", params: {} };
  expect(AudiobookDesiredSettingsReviewSchema.parse({ ...review, reasonMessage })).toEqual({ ...review, reasonMessage });
  expect(AudiobookDesiredSettingsReviewSchema.safeParse({ ...review,
    reasonMessage: { key: "x".repeat(257) },
  }).success).toBe(false);
  expect(AudiobookDesiredSettingsReviewSchema.safeParse({ ...review,
    reasonMessage: { key: "successMessage.desired.audiobookSeparate", params: { apiValue0: "x".repeat(4097) } },
  }).success).toBe(false);
  expect(
    AudiobookDesiredSettingsReviewSchema.safeParse({ ...review, clientPath: "C:/" }).success
  ).toBe(false);
  expect(
    AudiobookDesiredSettingsReviewSchema.safeParse({
      ...review,
      rootOptions: Array.from({ length: 65 }, (_, index) => ({
        id: `${id.slice(0, -1)}${index % 10}`,
        label: "Audio",
        path: "C:/media/audio",
      })),
    }).success
  ).toBe(false);
});
