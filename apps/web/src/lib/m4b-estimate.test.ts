import { describe, expect, it } from "vitest";
import { bitrateBitsPerSecond, estimateM4bBytes } from "./m4b-estimate.js";

describe("M4B size estimate", () => {
  it("multiplies duration by bitrate with a small container allowance", () => {
    // 10 hours at 64 kbps is 288 MB of audio
    expect(estimateM4bBytes(36_000, "64k")).toBe(Math.round(288_000_000 * 1.02));
    expect(bitrateBitsPerSecond("128k")).toBe(128_000);
  });

  it("gives null without a duration or with an unknown bitrate", () => {
    expect(estimateM4bBytes(null, "128k")).toBeNull();
    expect(estimateM4bBytes(0, "128k")).toBeNull();
    expect(estimateM4bBytes(3600, "lossless")).toBeNull();
  });
});
