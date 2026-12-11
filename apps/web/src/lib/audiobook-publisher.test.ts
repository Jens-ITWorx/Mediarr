import { describe, expect, it } from "vitest";
import {
  audiobookPublisherAccess,
  createAudiobookPublisherChange,
  isAudiobookPublisherMetadata,
  isCurrentAudiobookPublisherMetadata,
  resolveAudiobookPublisherMetadata,
  validateAudiobookPublisher,
  type AudiobookPublisherMetadata,
} from "./audiobook-publisher.js";

const editionId = "11111111-1111-4111-8111-111111111111";
const workIdentityId = "22222222-2222-4222-8222-222222222222";
const revision = "a".repeat(64);

const detail = {
  identityId: editionId,
  workIdentityId,
  publisher: "Original publisher",
};

const metadata: AudiobookPublisherMetadata = {
  editionId,
  workIdentityId,
  publisher: "Original publisher",
  locked: false,
  revision,
};

describe("Audiobook publisher metadata", () => {
  it("accepts only a complete snapshot with lowercase SHA-256 revision", () => {
    expect(isAudiobookPublisherMetadata(metadata)).toBe(true);
    expect(isAudiobookPublisherMetadata({ ...metadata, revision: "A".repeat(64) })).toBe(false);
    expect(isAudiobookPublisherMetadata({ ...metadata, editionId: "missing" })).toBe(false);
    expect(isAudiobookPublisherMetadata({ ...metadata, publisher: "  " })).toBe(false);
    expect(isAudiobookPublisherMetadata({ ...metadata, locked: "true" })).toBe(false);
    expect(isAudiobookPublisherMetadata({ ...metadata, unexpected: true })).toBe(false);
  });

  it("cross-checks metadata against the current Edition and Work identity and publisher", () => {
    expect(resolveAudiobookPublisherMetadata(metadata, detail)).toEqual(metadata);
    expect(
      resolveAudiobookPublisherMetadata({ ...metadata, editionId: workIdentityId }, detail)
    ).toBe(null);
    expect(
      resolveAudiobookPublisherMetadata({ ...metadata, publisher: "Other publisher" }, detail)
    ).toBe(null);
    expect(
      resolveAudiobookPublisherMetadata(metadata, { ...detail, workIdentityId: editionId })
    ).toBe(null);
  });

  it("keeps a reviewed save current only while revision and all displayed values match", () => {
    expect(isCurrentAudiobookPublisherMetadata(metadata, detail, editionId, metadata)).toBe(true);
    expect(
      isCurrentAudiobookPublisherMetadata(
        { ...metadata, revision: "b".repeat(64) },
        detail,
        editionId,
        metadata
      )
    ).toBe(false);
    expect(
      isCurrentAudiobookPublisherMetadata(
        { ...metadata, publisher: "Changed" },
        detail,
        editionId,
        metadata
      )
    ).toBe(false);
    expect(isCurrentAudiobookPublisherMetadata(metadata, detail, workIdentityId, metadata)).toBe(
      false
    );
  });

  it("trims valid publisher names and refuses blank, control, non-string and overlong values", () => {
    expect(validateAudiobookPublisher("  Acme Audio  ")).toEqual({
      valid: true,
      value: "Acme Audio",
    });
    expect(validateAudiobookPublisher(" ")).toEqual({ valid: false, reason: "blank" });
    expect(validateAudiobookPublisher("bad\nname")).toEqual({ valid: false, reason: "control" });
    expect(validateAudiobookPublisher("Acme Audio\n")).toEqual({
      valid: false,
      reason: "control",
    });
    expect(validateAudiobookPublisher("x".repeat(301))).toEqual({
      valid: false,
      reason: "too-long",
    });
    expect(validateAudiobookPublisher("x".repeat(300))).toEqual({
      valid: true,
      value: "x".repeat(300),
    });
    expect(validateAudiobookPublisher(4)).toEqual({ valid: false, reason: "type" });
  });

  it("creates a field-only CAS change and permits null to set the manual lock", () => {
    expect(createAudiobookPublisherChange(metadata, "New publisher")).toEqual({
      publisher: "New publisher",
    });
    expect(createAudiobookPublisherChange(metadata, null)).toEqual({ publisher: null });
    expect(
      createAudiobookPublisherChange({ ...metadata, publisher: null, locked: true }, null)
    ).toBe(null);
    expect(createAudiobookPublisherChange(metadata, " ")).toBe(null);
    expect(createAudiobookPublisherChange(null, "New publisher")).toBe(null);
  });

  it("allows editing only with current admin, idle detail, literal Observe false and matching metadata", () => {
    const input = {
      sessionReady: true,
      isAdmin: true,
      observeReady: true,
      observe: false,
      detailReady: true,
      metadataReady: true,
      routeEditionId: editionId,
      detail,
      metadata,
    };
    expect(audiobookPublisherAccess(input)).toEqual({ allowed: true });
    expect(audiobookPublisherAccess({ ...input, observe: undefined })).toEqual({
      allowed: false,
      reason: "observe-unknown",
    });
    expect(audiobookPublisherAccess({ ...input, observe: true })).toEqual({
      allowed: false,
      reason: "observe-active",
    });
    expect(audiobookPublisherAccess({ ...input, isAdmin: false })).toEqual({
      allowed: false,
      reason: "admin-required",
    });
    expect(audiobookPublisherAccess({ ...input, sessionReady: false })).toEqual({
      allowed: false,
      reason: "session-unknown",
    });
    expect(audiobookPublisherAccess({ ...input, detailReady: false })).toEqual({
      allowed: false,
      reason: "detail-unknown",
    });
    expect(audiobookPublisherAccess({ ...input, routeEditionId: workIdentityId })).toEqual({
      allowed: false,
      reason: "metadata-unknown",
    });
    expect(audiobookPublisherAccess({ ...input, metadataReady: false })).toEqual({
      allowed: false,
      reason: "metadata-unknown",
    });
    expect(
      audiobookPublisherAccess({ ...input, metadata: { ...metadata, publisher: "Other" } })
    ).toEqual({
      allowed: false,
      reason: "metadata-unknown",
    });
  });
});
