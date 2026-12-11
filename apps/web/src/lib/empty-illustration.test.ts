import { describe, expect, it } from "vitest";
import { illustrationKindForPath } from "./empty-illustration.js";

describe("empty-state illustration per library (VI108)", () => {
  it("follows the library the page lives under", () => {
    expect(illustrationKindForPath("/movies")).toBe("movie");
    expect(illustrationKindForPath("/movie/abc")).toBe("movie");
    expect(illustrationKindForPath("/series/12/season/1")).toBe("series");
    expect(illustrationKindForPath("/audiobooks")).toBe("audiobook");
    expect(illustrationKindForPath("/books")).toBe("book");
    expect(illustrationKindForPath("/comics")).toBe("comic");
    expect(illustrationKindForPath("/podcasts/x")).toBe("podcast");
    expect(illustrationKindForPath("/games")).toBe("game");
    expect(illustrationKindForPath("/music/artist/1")).toBe("music");
  });

  it("draws nothing outside a library", () => {
    expect(illustrationKindForPath("/settings")).toBeNull();
    expect(illustrationKindForPath("/moviesettings")).toBeNull();
    expect(illustrationKindForPath("/")).toBeNull();
    expect(illustrationKindForPath(undefined)).toBeNull();
  });
});
