import { describe, expect, it } from "vitest";
import { qualityBucket } from "./qualityBuckets.js";

describe("qualityBucket (VI042)", () => {
  it("maps recorded import qualities onto resolution tiers", () => {
    expect(qualityBucket("Bluray-2160p")).toBe("2160p");
    expect(qualityBucket("WEB 4K")).toBe("2160p");
    expect(qualityBucket("WEBDL-1080p")).toBe("1080p");
    expect(qualityBucket("HDTV-720p")).toBe("720p");
    expect(qualityBucket("DVD")).toBe("sd");
    expect(qualityBucket(null)).toBeNull();
    expect(qualityBucket("")).toBeNull();
  });
});
