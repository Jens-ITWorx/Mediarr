import { describe, expect, it } from "vitest";
import { qualityLabel } from "./quality-label.js";

describe("one quality notation (VI121)", () => {
  it("writes resolution then source", () => {
    expect(qualityLabel("WEBRip-1080p")).toBe("1080p WEB");
    expect(qualityLabel("WEBDL-1080p")).toBe("1080p WEB");
    expect(qualityLabel("Bluray-2160p")).toBe("2160p Blu-ray");
    expect(qualityLabel("Bluray-2160p Remux")).toBe("2160p Blu-ray Remux");
    expect(qualityLabel("HDTV-720p")).toBe("720p TV");
    expect(qualityLabel("1080p")).toBe("1080p");
    expect(qualityLabel("DVD")).toBe("DVD");
  });
  it("keeps unknown names and says nothing for empty ones", () => {
    expect(qualityLabel("Unknown")).toBe("Unknown");
    expect(qualityLabel("")).toBeNull();
    expect(qualityLabel(null)).toBeNull();
  });
});
