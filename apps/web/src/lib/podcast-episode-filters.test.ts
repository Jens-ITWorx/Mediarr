import { describe, expect, it } from "vitest";
import { episodeFilterCount, visibleEpisodeFilters } from "./podcast-episode-filters.js";

describe("podcast episode filters (OM086)", () => {
  it("shows the extras chip only with a known positive count or when selected", () => {
    expect(visibleEpisodeFilters({ extras: 2 }, "all")).toContain("extras");
    expect(visibleEpisodeFilters({ extras: 0 }, "all")).not.toContain("extras");
    expect(visibleEpisodeFilters({}, "all")).not.toContain("extras");
    expect(visibleEpisodeFilters(undefined, "extras")).toContain("extras");
  });
  it("never shows an unknown count as zero", () => {
    expect(episodeFilterCount({ all: 3 }, "all")).toBe("3");
    expect(episodeFilterCount({}, "extras")).toBe("—");
    expect(episodeFilterCount({ failed: -1 }, "failed")).toBe("—");
  });
});
