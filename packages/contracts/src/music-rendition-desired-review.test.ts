import { describe, expect, it } from "vitest";
import {
  musicRenditionDesiredAcquisitionConfirmSchema,
  musicRenditionDesiredAcquisitionQueuedSchema,
  musicRenditionDesiredAcquisitionReviewSchema,
  musicRenditionDesiredSettingsQuerySchema,
  musicRenditionDesiredSettingsWriteSchema,
} from "./music-rendition-desired-review.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const target = { albumIdentityId: id(1), editionId: id(2), representationId: id(3) };
const review = {
  version: 1,
  actorUserId: id(4),
  target,
  track: { id: id(7), discNumber: 1, trackNumber: 2, title: "Second" },
  preparedRevision: "a".repeat(64),
  desiredRevision: "c".repeat(64),
  root: { id: id(5), label: "Desired" },
  audioGoal: { version: 1, tier: "lossy", codec: "aac" },
  quality: {
    requireComplete: { value: true, source: "edition" },
    minFormatTier: { value: "lossy", source: "global" },
  },
  tracks: { total: 2, unmapped: 1 },
  activeJobId: null,
  access: { canAcquire: true, reason: null },
  reviewToken: "b".repeat(64),
};

describe("desired Music settings and acquisition wire", () => {
  it("accepts bounded presentation beside a denial without changing the reviewed target or token", () => {
    const reasonMessage = { key: "successMessage.desired.musicQueued", params: {} };
    const wire = { ...review, access: { canAcquire: false, reason: "Queued upstream $& {apiValue0}", reasonMessage } };
    const parsed = musicRenditionDesiredAcquisitionReviewSchema.parse(wire);
    expect(parsed).toEqual(wire);
    expect(parsed.reviewToken).toBe(review.reviewToken);
    expect(musicRenditionDesiredAcquisitionReviewSchema.safeParse({ ...wire,
      access: { ...wire.access, reasonMessage: { key: "bad", params: { apiValue0: "x".repeat(4097) } } },
    }).success).toBe(false);
  });
  it("parses a JSON audio goal query and rejects malformed goals", () => {
    expect(
      musicRenditionDesiredSettingsQuerySchema.parse({
        editionId: id(2),
        audioTarget: '{"version":1,"tier":"lossy","codec":"aac"}',
      }).audioTarget
    ).toEqual({ version: 1, tier: "lossy", codec: "aac" });
    for (const audioTarget of ["{", '{"version":1,"tier":"lossless","codec":"mp3"}'])
      expect(
        musicRenditionDesiredSettingsQuerySchema.safeParse({ editionId: id(2), audioTarget })
          .success
      ).toBe(false);
  });

  it("limits settings writes to reviewed revision, candidate and token fields", () => {
    const write = {
      version: 1,
      editionId: id(2),
      assignment: {
        profileId: id(8),
        rootFolderId: id(5),
        audioTarget: { version: 1, tier: "lossy", codec: "aac" },
      },
      expectedRevision: "a".repeat(64),
      expectedCandidateRevision: "c".repeat(64),
      reviewToken: "b".repeat(64),
    };
    expect(musicRenditionDesiredSettingsWriteSchema.parse(write)).toEqual(write);
    for (const extra of [{ actorUserId: id(4) }, { target }, { root: { path: "/private" } }])
      expect(
        musicRenditionDesiredSettingsWriteSchema.safeParse({ ...write, ...extra }).success
      ).toBe(false);
  });

  it("accepts an exact one-track desired review", () => {
    expect(musicRenditionDesiredAcquisitionReviewSchema.parse(review)).toEqual(review);
  });

  it.each([
    { ...review, track: null },
    { ...review, desiredRevision: null },
    { ...review, access: { canAcquire: true, reason: "denied" } },
    { ...review, tracks: { total: 1, unmapped: 2 } },
    { ...review, root: { ...review.root, path: "/private/music" } },
    { ...review, reviewToken: "not-a-token" },
  ])("refuses an incoherent or private-field desired review", (payload) => {
    expect(musicRenditionDesiredAcquisitionReviewSchema.safeParse(payload).success).toBe(false);
  });

  it("allows a held review without a track", () => {
    const held = {
      ...review,
      track: null,
      desiredRevision: null,
      access: { canAcquire: false, reason: "No unmapped track remains" },
    };
    expect(musicRenditionDesiredAcquisitionReviewSchema.parse(held)).toEqual(held);
  });

  it("limits confirmation and acknowledgment to the exact reviewed track", () => {
    const confirm = {
      version: 1,
      editionId: id(2),
      trackId: id(7),
      expectedPreparedRevision: "a".repeat(64),
      expectedDesiredRevision: "c".repeat(64),
      reviewToken: "b".repeat(64),
    };
    expect(musicRenditionDesiredAcquisitionConfirmSchema.parse(confirm)).toEqual(confirm);
    expect(
      musicRenditionDesiredAcquisitionConfirmSchema.safeParse({ ...confirm, rootFolderId: id(5) })
        .success
    ).toBe(false);
    const ack = { version: 1, target, trackId: id(7), jobId: id(9), disposition: "queued" };
    expect(musicRenditionDesiredAcquisitionQueuedSchema.parse(ack)).toEqual(ack);
    expect(
      musicRenditionDesiredAcquisitionQueuedSchema.safeParse({ ...ack, disposition: "fulfilled" })
        .success
    ).toBe(false);
  });
});
