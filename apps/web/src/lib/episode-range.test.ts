import { describe, expect, it } from "vitest";
import { episodeRange } from "./episode-range.js";

const ids = ["e1", "e2", "e3", "e4", "e5"];

describe("episodeRange (FS089)", () => {
  it("covers the run between anchor and target in either direction, inclusive", () => {
    expect(episodeRange(ids, "e2", "e4")).toEqual(["e2", "e3", "e4"]);
    expect(episodeRange(ids, "e5", "e3")).toEqual(["e3", "e4", "e5"]);
  });

  it("falls back to a single toggle without a usable anchor", () => {
    expect(episodeRange(ids, null, "e3")).toBeNull();
    expect(episodeRange(ids, "e3", "e3")).toBeNull();
    expect(episodeRange(ids, "other-season", "e3")).toBeNull();
  });
});
