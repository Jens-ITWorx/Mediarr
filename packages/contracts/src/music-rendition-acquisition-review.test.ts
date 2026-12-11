import { describe, expect, it } from "vitest";
import {
  musicRenditionAcquisitionConfirmSchema,
  musicRenditionAcquisitionQueuedSchema,
  musicRenditionAcquisitionReviewSchema,
} from "./music-rendition-acquisition-review.js";
import { musicRepresentationReadinessSchema } from "./music-representation-readiness.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const target = { albumIdentityId: id(1), editionId: id(2), representationId: id(3) };
const review = {
  version: 1,
  actorUserId: id(4),
  target,
  bindingRevision: "a".repeat(64),
  reviewToken: "b".repeat(64),
  slotKey: "lossless",
  root: { id: id(5), label: "Lossless" },
  audioGoal: { version: 1, tier: "lossless", codec: "flac" },
  quality: {
    requireComplete: { value: true, source: "edition" },
    minFormatTier: { value: "lossless", source: "global" },
  },
  tracks: { total: 2, registered: 0, unmapped: 2, registeredMissing: 0 },
  access: { canAcquire: true, reason: null },
};

describe("reviewed Music rendition acquisition wire", () => {
  it("accepts a separate scoped review without changing configuration-only readiness", () => {
    expect(musicRenditionAcquisitionReviewSchema.parse(review)).toEqual(review);
    const readiness = {
      version: 1,
      albumId: id(1),
      editionId: id(2),
      revision: "a".repeat(64),
      status: "prepared",
      canActivate: false,
      reason: "consumers_pending",
      slots: [],
    };
    expect(musicRepresentationReadinessSchema.parse(readiness)).toEqual(readiness);
    expect(
      musicRepresentationReadinessSchema.safeParse({ ...readiness, canActivate: true }).success
    ).toBe(false);
  });

  it.each([
    { ...review, binding: { root: { path: "/private/library" } } },
    { ...review, root: { ...review.root, path: "/private/library" } },
    { ...review, target: { ...target, rootFolderId: id(5) } },
    { ...review, tracks: { ...review.tracks, unmapped: 1 } },
    { ...review, reviewToken: "not-a-review" },
    { ...review, actorUserId: "unknown" },
  ])("refuses malformed or private-field review payloads", (payload) => {
    expect(musicRenditionAcquisitionReviewSchema.safeParse(payload).success).toBe(false);
  });

  it("limits confirmation to reviewed edition/binding/token fields", () => {
    const input = {
      version: 1,
      editionId: id(2),
      expectedBindingRevision: "a".repeat(64),
      reviewToken: "b".repeat(64),
    };
    expect(musicRenditionAcquisitionConfirmSchema.parse(input)).toEqual(input);
    for (const extra of [
      { actorUserId: id(4) },
      { rootFolderId: id(5) },
      { target },
      { confirmed: true },
    ])
      expect(musicRenditionAcquisitionConfirmSchema.safeParse({ ...input, ...extra }).success).toBe(
        false
      );
  });

  it.each(["queued", "already_queued"])("accepts the exact %s acknowledgment", (disposition) => {
    const acknowledgment = { version: 1, target, jobId: id(6), disposition };
    expect(musicRenditionAcquisitionQueuedSchema.parse(acknowledgment)).toEqual(acknowledgment);
    expect(
      musicRenditionAcquisitionQueuedSchema.safeParse({
        ...acknowledgment,
        disposition: "fulfilled",
      }).success
    ).toBe(false);
    expect(
      musicRenditionAcquisitionQueuedSchema.safeParse({ ...acknowledgment, jobId: "unverified" })
        .success
    ).toBe(false);
  });
});
