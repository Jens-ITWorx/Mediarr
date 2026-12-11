import { describe, expect, it } from "vitest";
import { albumPlayingTime, albumRowFacts } from "./music-album-facts.js";

describe("OM011 album row facts", () => {
  it("formats playing time in minutes and hours", () => {
    expect(albumPlayingTime(3125)).toBe("52 min");
    expect(albumPlayingTime(4320)).toBe("1 h 12 min");
    expect(albumPlayingTime(20)).toBe("1 min");
    expect(albumPlayingTime(null)).toBeNull();
    expect(albumPlayingTime(0)).toBeNull();
    expect(albumPlayingTime(Number.NaN)).toBeNull();
  });
  it("joins year, length and multi-disc count, saying an unknown length once", () => {
    expect(albumRowFacts({ releaseYear: 2003, durationSeconds: 3125, discCount: 2, trackCount: 12 })).toBe(
      "2003 · 52 min · 2 discs"
    );
    expect(albumRowFacts({ releaseYear: 2003, durationSeconds: 3125, discCount: 1, trackCount: 12 })).toBe(
      "2003 · 52 min"
    );
    expect(albumRowFacts({ releaseYear: null, durationSeconds: null, discCount: 1, trackCount: 12 })).toBe(
      "Length unknown"
    );
    expect(albumRowFacts({ releaseYear: 1999, trackCount: 0 })).toBe("1999");
  });
});
