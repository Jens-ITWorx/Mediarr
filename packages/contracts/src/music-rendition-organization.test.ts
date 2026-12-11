import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  musicRenditionOrganizationReviewSchema,
  musicRenditionOrganizationConfirmSchema,
} from "./music-rendition-organization.js";

const target = {
  albumIdentityId: randomUUID(),
  editionId: randomUUID(),
  representationId: randomUUID(),
  trackId: randomUUID(),
  fileAssetId: randomUUID(),
};
const review = () => ({
  version: 1,
  actorUserId: randomUUID(),
  target,
  slotKey: "flac",
  root: { id: randomUUID(), label: "Archive" },
  status: "ready",
  currentRelativePath: "old.flac",
  proposedRelativePath: "Artist/Album/01 Track.flac",
  reviewToken: "a".repeat(64),
  access: { canOrganize: true, reason: null },
});
describe("private-path-safe rendition organization contracts", () => {
  it("accepts the exact reviewed relative-path tuple", () => {
    expect(musicRenditionOrganizationReviewSchema.parse(review()).target).toEqual(target);
  });
  it.each([
    "/mnt/private/file.flac",
    "C:/private/file.flac",
    "../file.flac",
    "Artist/../file.flac",
    "Artist\\file.flac",
    "Artist//file.flac",
  ])("refuses unsafe public path %s", (value) => {
    expect(
      musicRenditionOrganizationReviewSchema.safeParse({ ...review(), currentRelativePath: value })
        .success
    ).toBe(false);
  });
  it("requires a token for ready state and denies mutation for a review-required state", () => {
    expect(
      musicRenditionOrganizationReviewSchema.safeParse({ ...review(), reviewToken: null }).success
    ).toBe(false);
    expect(
      musicRenditionOrganizationReviewSchema.safeParse({
        ...review(),
        status: "needs_review",
        reviewToken: null,
      }).success
    ).toBe(false);
    expect(
      musicRenditionOrganizationReviewSchema.safeParse({
        ...review(),
        status: "needs_review",
        reviewToken: null,
        proposedRelativePath: null,
        access: { canOrganize: false, reason: "Current receipt required" },
      }).success
    ).toBe(true);
  });
  it("rejects caller paths and other unknown confirmation fields", () => {
    const change = {
      version: 1,
      editionId: target.editionId,
      fileAssetId: target.fileAssetId,
      reviewToken: "a".repeat(64),
    };
    expect(musicRenditionOrganizationConfirmSchema.parse(change)).toEqual(change);
    expect(
      musicRenditionOrganizationConfirmSchema.safeParse({ ...change, targetPath: "/private" })
        .success
    ).toBe(false);
  });
});
