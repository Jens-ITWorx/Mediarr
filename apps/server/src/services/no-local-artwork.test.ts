import { describe, expect, it } from "vitest";
import { forgetNoLocalArtwork, knownWithoutLocalArtwork, rememberNoLocalArtwork } from "./local-artwork.js";

describe("AU-B1 memory of identities without a local image", () => {
  it("hides an identity for a bounded time and forgets it when an image is found", () => {
    const id = "no-local-artwork-test-identity";
    const now = 1_000_000;
    expect(knownWithoutLocalArtwork(id, now)).toBe(false);
    rememberNoLocalArtwork(id, now);
    expect(knownWithoutLocalArtwork(id, now + 60_000)).toBe(true);
    // the window ends: the identity is offered (and looked at) again
    expect(knownWithoutLocalArtwork(id, now + 13 * 60 * 60 * 1000)).toBe(false);
    rememberNoLocalArtwork(id, now);
    forgetNoLocalArtwork(id);
    expect(knownWithoutLocalArtwork(id, now + 60_000)).toBe(false);
  });
});
