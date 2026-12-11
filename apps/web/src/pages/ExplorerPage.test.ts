import { describe, expect, it } from "vitest";
import {
  audioReviewIdForCurrentScope,
  clearAudioReviewReceipt,
  isCurrentSearchSource,
  canAcquireReviewedAudio,
} from "./ExplorerPage.js";

const reviewId = "550e8400-e29b-41d4-a716-446655440000";
const resourceRef = "audiobook-edition:edition-1";

describe("Audio manual-review receipt state", () => {
  it.each([
    ["admin", true, true, false, true],
    ["readonly", true, true, false, false],
    ["admin", false, true, false, false],
    ["admin", true, false, false, false],
    ["admin", true, true, true, false],
    ["admin", true, true, null, false],
  ])(
    "requires current actor/mode for reviewed acquisition: %s %s %s %s",
    (role, sessionReady, modeReady, observe, expected) => {
      expect(canAcquireReviewedAudio({ reviewId, role, sessionReady, modeReady, observe })).toBe(
        expected
      );
    }
  );
  it("accepts only a valid receipt for the current resource and representation slot", () => {
    expect(
      audioReviewIdForCurrentScope(reviewId, resourceRef, "m4b", resourceRef, resourceRef, "m4b")
    ).toBe(reviewId);
    expect(
      audioReviewIdForCurrentScope(
        "not-a-uuid",
        resourceRef,
        "m4b",
        resourceRef,
        resourceRef,
        "m4b"
      )
    ).toBeNull();
  });

  it.each([
    ["resource", "audiobook-edition:edition-2", "m4b"],
    ["representation slot", resourceRef, "mp3"],
  ])("invalidates the receipt when the %s changes", (_change, selectedResource, selectedSlot) => {
    expect(
      audioReviewIdForCurrentScope(
        reviewId,
        resourceRef,
        "m4b",
        resourceRef,
        selectedResource,
        selectedSlot
      )
    ).toBeNull();
  });

  it("clears a prior receipt when a resource or slot edit updates evaluation state", () => {
    const evaluation = { attemptId: "attempt-1", reviewId };
    expect(clearAudioReviewReceipt(evaluation)).toEqual({ attemptId: "attempt-1", reviewId: null });
  });

  it("rejects results from a superseded in-flight search", () => {
    const previousStream = {};
    const currentStream = {};
    expect(isCurrentSearchSource(previousStream, currentStream)).toBe(false);
    expect(isCurrentSearchSource(currentStream, currentStream)).toBe(true);
  });
});
