import { describe, expect, it } from "vitest";
import { deriveCategory, isMediarrCategory, DEFAULT_CATEGORY_TEMPLATE } from "./categories.js";

describe("deriveCategory", () => {
  it("derives domain- and representation-aware categories", () => {
    expect(deriveCategory({ domain: "movie", representation: "2160p" })).toBe("mediarr-movies-2160p");
    expect(deriveCategory({ domain: "series", representation: "1080p" })).toBe("mediarr-tv-1080p");
    expect(deriveCategory({ domain: "music", representation: "flac" })).toBe("mediarr-music-flac");
    expect(deriveCategory({ domain: "comic", representation: "cbz" })).toBe("mediarr-comics-cbz");
  });

  it("collapses cleanly when no representation (single-version setups)", () => {
    expect(deriveCategory({ domain: "movie" })).toBe("mediarr-movies");
    expect(deriveCategory({ domain: "movie", representation: null })).toBe("mediarr-movies");
  });

  it("sanitizes and maps unknown domains", () => {
    expect(deriveCategory({ domain: "adult", representation: "2160p HDR" })).toBe("mediarr-adult-2160p-hdr");
  });

  it("honors a custom template", () => {
    expect(deriveCategory({ domain: "movie", representation: "2160p" }, "{domain}.{representation}")).toBe("movies.2160p");
    expect(deriveCategory({ domain: "movie" }, "arr-{representation}-{domain}")).toBe("arr-movies");
  });

  it("recognizes Mediarr-owned categories for seed/cleanup gating", () => {
    expect(isMediarrCategory("mediarr-movies-2160p")).toBe(true);
    expect(isMediarrCategory("mediarr-tv")).toBe(true);
    expect(isMediarrCategory("radarr")).toBe(false);
    expect(isMediarrCategory(null)).toBe(false);
    expect(isMediarrCategory("MEDIARR-MUSIC")).toBe(true); // case-insensitive
  });

  it("default template is stable", () => {
    expect(DEFAULT_CATEGORY_TEMPLATE).toBe("mediarr-{domain}-{representation}");
  });
});
