import { describe, expect, it } from "vitest";
import { discographyComplete, musicBrainzArtistUrl, suggestSortName } from "./music-artist-links.js";

describe("music artist links", () => {
  it("links only a well-formed MBID", () => {
    expect(musicBrainzArtistUrl("B10BBBFC-CF9E-42E0-BE17-E2C3E1D2600D")).toBe(
      "https://musicbrainz.org/artist/b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d"
    );
    expect(musicBrainzArtistUrl("javascript:alert(1)")).toBeNull();
    expect(musicBrainzArtistUrl(null)).toBeNull();
  });

  it("calls a discography complete only when every followed album is in", () => {
    const full = { trackCount: 10, fileCount: 10, followed: true };
    expect(discographyComplete([full, { trackCount: 5, fileCount: 0, followed: false }])).toBe(true);
    expect(discographyComplete([full, { trackCount: 5, fileCount: 4, followed: true }])).toBe(false);
    expect(discographyComplete([{ trackCount: 0, fileCount: 0, followed: true }])).toBe(false);
    expect(discographyComplete([{ ...full, followed: false }])).toBe(false);
    expect(discographyComplete([full, { ...full, followed: null }])).toBe(false);
  });

  it("moves a leading article to the end", () => {
    expect(suggestSortName("The Beatles", "The Beatles")).toBe("Beatles, The");
    expect(suggestSortName("De Dijk", null)).toBe("Dijk, De");
    expect(suggestSortName("Les Négresses Vertes", null)).toBe("Négresses Vertes, Les");
    expect(suggestSortName("The Beatles", "Beatles, The")).toBeNull();
    expect(suggestSortName("Theo Maassen", null)).toBeNull();
    expect(suggestSortName("Muse", null)).toBeNull();
  });
});
