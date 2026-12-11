import { describe, expect, it } from "vitest";
import { distinctEpisodeCover } from "./podcast-episode-cover.js";

describe("distinctEpisodeCover (OM090)", () => {
  it("returns an episode cover only when it differs from the show's", () => {
    expect(distinctEpisodeCover("/api/v1/podcast-art/e", "/api/v1/podcast-art/s")).toBe("/api/v1/podcast-art/e");
    expect(distinctEpisodeCover("/api/v1/podcast-art/s", "/api/v1/podcast-art/s")).toBeNull();
    expect(distinctEpisodeCover(null, "/x")).toBeNull();
    expect(distinctEpisodeCover("  ", null)).toBeNull();
    expect(distinctEpisodeCover("/e", null)).toBe("/e");
  });
});
