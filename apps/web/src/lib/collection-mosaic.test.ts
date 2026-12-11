import { describe, expect, it } from "vitest";
import { collectionCardArtwork } from "./collection-mosaic.js";

describe("collection card artwork (FS116)", () => {
  it("prefers the collection's own poster", () => {
    expect(collectionCardArtwork("/api/v1/artwork/poster/c", ["/api/v1/artwork/poster/a"])).toEqual({
      posterUrl: "/api/v1/artwork/poster/c",
      mosaic: [],
    });
  });
  it("uses one member poster directly and several as a mosaic of at most four", () => {
    expect(collectionCardArtwork(null, ["/api/v1/artwork/poster/a"]).posterUrl).toBe("/api/v1/artwork/poster/a");
    const five = ["a", "b", "c", "d", "e"].map((id) => `/api/v1/artwork/poster/${id}`);
    expect(collectionCardArtwork(null, five).mosaic).toEqual(five.slice(0, 4));
  });
  it("ignores foreign or malformed URLs and missing fields", () => {
    expect(collectionCardArtwork(null, ["https://evil.example/x.jpg", 3])).toEqual({ posterUrl: null, mosaic: [] });
    expect(collectionCardArtwork(null, undefined)).toEqual({ posterUrl: null, mosaic: [] });
  });
});
