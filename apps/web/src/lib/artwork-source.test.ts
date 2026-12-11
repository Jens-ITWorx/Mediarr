import { describe, expect, it } from "vitest";
import { artworkIdentityFromUrl, artworkResolutionLine, artworkSourceLine } from "./artwork-source.js";

describe("OM021 cover lightbox source and resolution", () => {
  it("names a known provider and its host", () => {
    const line = artworkSourceLine({ source: "provider", provider: "musicbrainz", host: "coverartarchive.org", fetchedAt: null });
    expect(line).toContain("MusicBrainz");
    expect(line).toContain("coverartarchive.org");
  });
  it("keeps an unknown provider name as recorded", () => {
    expect(artworkSourceLine({ source: "provider", provider: "acme", host: null, fetchedAt: null })).toContain("acme");
  });
  it("says a local file or an unknown source honestly", () => {
    const local = artworkSourceLine({ source: "local", provider: null, host: null, fetchedAt: null });
    const none = artworkSourceLine({ source: "none", provider: null, host: null, fetchedAt: null });
    expect(local).not.toBe(none);
    expect(artworkSourceLine(null)).toBe(none);
  });
  it("only reports a measured resolution", () => {
    expect(artworkResolutionLine({ width: 1200, height: 1000 })).toContain("1200");
    expect(artworkResolutionLine(null)).toBe(artworkResolutionLine({ width: 0, height: 0 }));
  });
  it("reads the identity from a same-origin poster URL only", () => {
    expect(artworkIdentityFromUrl("/api/v1/artwork/poster/abc-1?w=200")).toBe("abc-1");
    expect(artworkIdentityFromUrl("https://example.org/api/v1/artwork/poster/x")).toBeNull();
    expect(artworkIdentityFromUrl(null)).toBeNull();
  });
});
