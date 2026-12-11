import { describe, expect, it } from "vitest";
import { displaySizedArtUrl, requestedPosterWidth } from "./routes/artwork.js";

describe("displaySizedArtUrl", () => {
  it("asks TMDB for a display size instead of the original", () => {
    expect(displaySizedArtUrl("https://image.tmdb.org/t/p/original/abc.jpg", "poster")).toBe(
      "https://image.tmdb.org/t/p/w500/abc.jpg"
    );
    expect(displaySizedArtUrl("https://image.tmdb.org/t/p/original/abc.jpg", "backdrop")).toBe(
      "https://image.tmdb.org/t/p/w1280/abc.jpg"
    );
    expect(displaySizedArtUrl("https://image.tmdb.org/t/p/w780/abc.jpg", "poster")).toBe(
      "https://image.tmdb.org/t/p/w500/abc.jpg"
    );
  });

  it("never upscales a stored smaller size", () => {
    expect(displaySizedArtUrl("https://image.tmdb.org/t/p/w342/abc.jpg", "poster")).toBe(
      "https://image.tmdb.org/t/p/w342/abc.jpg"
    );
  });

  it("serves the smaller srcset widths a poster card asks for (MA033)", () => {
    expect(displaySizedArtUrl("https://image.tmdb.org/t/p/original/abc.jpg", "poster", 185)).toBe(
      "https://image.tmdb.org/t/p/w185/abc.jpg"
    );
    expect(displaySizedArtUrl("https://image.tmdb.org/t/p/w500/abc.jpg", "poster", 342)).toBe(
      "https://image.tmdb.org/t/p/w342/abc.jpg"
    );
    // a width never reaches backdrops and never exceeds the display size
    expect(displaySizedArtUrl("https://image.tmdb.org/t/p/original/abc.jpg", "backdrop", 185)).toBe(
      "https://image.tmdb.org/t/p/w1280/abc.jpg"
    );
    expect(requestedPosterWidth("342")).toBe(342);
    expect(requestedPosterWidth("780")).toBeUndefined();
    expect(requestedPosterWidth(["185"])).toBeUndefined();
    expect(requestedPosterWidth(undefined)).toBeUndefined();
  });

  it("leaves other providers and unknown paths alone", () => {
    for (const url of [
      "https://covers.openlibrary.org/b/id/1-L.jpg",
      "https://image.tmdb.org/active.svg",
      "not a url",
    ])
      expect(displaySizedArtUrl(url, "poster")).toBe(url);
  });
});
