import { describe, expect, it } from "vitest";
import { profileUnused, readProfileUsage, setupLibraryHref } from "./profile-usage.js";

describe("profile usage (ST006)", () => {
  it("links movie and series setups to the filtered library and nothing else", () => {
    expect(setupLibraryHref({ id: "s 1", domain: "movie" })).toBe("/movies?representationProfileId=s+1");
    expect(setupLibraryHref({ id: "s2", domain: "series" })).toBe("/series?representationProfileId=s2");
    expect(setupLibraryHref({ id: "s3", domain: "music" })).toBeNull();
  });

  it("reads valid entries and drops malformed ones instead of guessing zeros", () => {
    const usage = readProfileUsage({
      usage: {
        a: { movies: 3, series: 1, lists: 0, setups: [{ id: "x", name: "Std", domain: "movie", titles: 3 }, { id: 5 }] },
        b: { movies: "3", series: 0, lists: 0, setups: [] },
        c: { movies: 0, series: 0, lists: 0, setups: [] },
      },
    });
    expect(usage.a).toEqual({ movies: 3, series: 1, lists: 0, setups: [{ id: "x", name: "Std", domain: "movie", titles: 3 }] });
    expect(usage.b).toBeUndefined();
    expect(profileUnused(usage.c!)).toBe(true);
    expect(profileUnused(usage.a!)).toBe(false);
    expect(readProfileUsage(null)).toEqual({});
  });
});
