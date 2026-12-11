import { describe, expect, it } from "vitest";
import { leanPosterSrc, posterSrcSet } from "./poster-srcset.js";

describe("poster srcset (MA033)", () => {
  it("offers three widths for Mediarr's own poster endpoint", () => {
    expect(posterSrcSet("/api/v1/artwork/poster/abc")).toBe(
      "/api/v1/artwork/poster/abc?w=185 185w, /api/v1/artwork/poster/abc?w=342 342w, /api/v1/artwork/poster/abc 500w"
    );
  });

  it("keeps an existing query, such as a selected artwork version", () => {
    expect(posterSrcSet("/api/v1/artwork/poster/abc?v=f00")).toContain(
      "/api/v1/artwork/poster/abc?v=f00&w=342 342w"
    );
  });

  it("leaves other sources alone", () => {
    for (const src of [null, undefined, "", "/fixture/card.png", "https://image.tmdb.org/t/p/w500/a.jpg", "/api/v1/artwork/backdrop/abc"])
      expect(posterSrcSet(src)).toBeUndefined();
  });
});


describe("lean posters (MA022)", () => {
  it("asks the server for the smallest width only", () => {
    expect(leanPosterSrc("/api/v1/artwork/poster/abc")).toBe("/api/v1/artwork/poster/abc?w=185");
    expect(leanPosterSrc("/api/v1/artwork/poster/abc?v=2")).toBe("/api/v1/artwork/poster/abc?v=2&w=185");
    expect(leanPosterSrc("https://elsewhere/x.jpg")).toBe("https://elsewhere/x.jpg");
    expect(leanPosterSrc(null)).toBeNull();
  });
});