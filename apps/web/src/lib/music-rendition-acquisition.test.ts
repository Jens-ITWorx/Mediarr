import { describe, expect, it } from "vitest";
import {
  musicRenditionAcquisitionAcquirePath,
  musicRenditionAcquisitionConfirmBody,
  musicRenditionAcquisitionPublicReason,
  musicRenditionAcquisitionReviewMatches,
  musicRenditionAcquisitionReviewPath,
  musicRenditionAcquisitionRootLabel,
  parseMusicRenditionAcquisitionAck,
  parseMusicRenditionAcquisitionReview,
} from "./music-rendition-acquisition.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const editionId = "22222222-2222-4222-8222-222222222222";
const representationId = "33333333-3333-4333-8333-333333333333";
const actorUserId = "44444444-4444-4444-8444-444444444444";
const target = { albumIdentityId: albumId, editionId, representationId };
const context = { albumId, editionId, representationId, actorUserId };
const review = () => ({
  version: 1,
  actorUserId,
  target,
  bindingRevision: "a".repeat(64),
  reviewToken: "b".repeat(64),
  slotKey: "flac",
  root: { id: "55555555-5555-4555-8555-555555555555", label: "Archive root" },
  audioGoal: { version: 1, tier: "lossless", codec: "flac" },
  quality: {
    requireComplete: { value: true, source: "entity" },
    minFormatTier: { value: "lossless", source: "library" },
    renditionTarget: {
      value: { version: 1, tier: "lossless", codec: "flac" },
      source: "representation",
    },
  },
  tracks: { total: 10, registered: 7, unmapped: 3, registeredMissing: 1 },
  access: { canAcquire: true, reason: null },
});

describe("Music rendition acquisition review boundary", () => {
  it("builds the exact edition review and acquire paths", () => {
    expect(musicRenditionAcquisitionReviewPath(albumId, representationId, editionId)).toBe(
      `/music/albums/${albumId}/representations/${representationId}/acquisition-review?editionId=${editionId}`
    );
    expect(musicRenditionAcquisitionAcquirePath(albumId, representationId)).toBe(
      `/music/albums/${albumId}/representations/${representationId}/acquire`
    );
    expect(() =>
      musicRenditionAcquisitionReviewPath("../private", representationId, editionId)
    ).toThrow();
    expect(() => musicRenditionAcquisitionAcquirePath(albumId, "bad-id")).toThrow();
  });

  it("accepts only the current actor and exact review target", () => {
    expect(parseMusicRenditionAcquisitionReview(review(), context)).toEqual(review());
    expect(() =>
      parseMusicRenditionAcquisitionReview(review(), { ...context, actorUserId: editionId })
    ).toThrow("could not be verified");
    expect(() =>
      parseMusicRenditionAcquisitionReview(
        { ...review(), target: { ...target, representationId: editionId } },
        context
      )
    ).toThrow("could not be verified");
    expect(() =>
      parseMusicRenditionAcquisitionReview({ ...review(), rawPath: "/private" }, context)
    ).toThrow();
    expect(() =>
      parseMusicRenditionAcquisitionReview(
        { ...review(), root: { ...review().root, path: "/private/music" } },
        context
      )
    ).toThrow();
  });

  it("binds confirmation to the reviewed edition, binding revision, and review token", () => {
    const parsed = parseMusicRenditionAcquisitionReview(review(), context);
    expect(musicRenditionAcquisitionConfirmBody(parsed)).toEqual({
      version: 1,
      editionId,
      expectedBindingRevision: "a".repeat(64),
      reviewToken: "b".repeat(64),
    });
    expect(
      musicRenditionAcquisitionReviewMatches(parsed, {
        ...parsed,
        access: { canAcquire: false, reason: "Changed" },
      })
    ).toBe(false);
    expect(musicRenditionAcquisitionReviewMatches(parsed, structuredClone(parsed))).toBe(true);
  });

  it("accepts only a strict acknowledgement for the current target", () => {
    const ack = {
      version: 1,
      target,
      jobId: "66666666-6666-4666-8666-666666666666",
      disposition: "queued",
    };
    expect(parseMusicRenditionAcquisitionAck(ack, target)).toEqual(ack);
    expect(
      parseMusicRenditionAcquisitionAck({ ...ack, disposition: "already_queued" }, target)
        .disposition
    ).toBe("already_queued");
    expect(() =>
      parseMusicRenditionAcquisitionAck(
        { ...ack, target: { ...target, editionId: representationId } },
        target
      )
    ).toThrow("could not be verified");
    expect(() =>
      parseMusicRenditionAcquisitionAck({ ...ack, privatePath: "/private" }, target)
    ).toThrow();
  });

  it("does not expose path-shaped access reasons", () => {
    expect(musicRenditionAcquisitionPublicReason("Policy denies acquisition")).toBe(
      "Policy denies acquisition"
    );
    expect(musicRenditionAcquisitionPublicReason("Root unavailable: /private")).toBe(
      "Acquisition is unavailable for this slot."
    );
    expect(musicRenditionAcquisitionPublicReason("Root unavailable (/srv/music/private)")).toBe(
      "Acquisition is unavailable for this slot."
    );
    expect(musicRenditionAcquisitionRootLabel("/mnt/music")).toBe("Registered root");
    expect(musicRenditionAcquisitionPublicReason(null)).toBe(
      "Acquisition is unavailable for this slot."
    );
  });
});
