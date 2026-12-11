import { describe, expect, it } from "vitest";
import { mediaKindIcon } from "./media-icons.js";

describe("mediaKindIcon", () => {
  it("uses the sidebar glyph for each media kind", () => {
    expect(mediaKindIcon("movie:1")).toBe("movie");
    expect(mediaKindIcon("season:s:2")).toBe("tv");
    expect(mediaKindIcon("episode:e")).toBe("tv");
    expect(mediaKindIcon("audiobook-edition:x")).toBe("headphones");
    expect(mediaKindIcon("book-edition:x")).toBe("menu_book");
  });

  it("falls back to a neutral media glyph", () => {
    expect(mediaKindIcon(null)).toBe("perm_media");
    expect(mediaKindIcon("unknown:1")).toBe("perm_media");
  });
});
