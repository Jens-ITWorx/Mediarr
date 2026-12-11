import { describe, expect, it } from "vitest";
import { offerRelatedMediaLink, relatedMediaVisible } from "./related-media-visibility.js";

describe("FS024 related media visibility", () => {
  it("hides an empty section until linking is requested", () => {
    expect(relatedMediaVisible(0, false)).toBe(false);
    expect(relatedMediaVisible(0, true)).toBe(true);
    expect(relatedMediaVisible(2, false)).toBe(true);
  });
  it("keeps the section when the count is unknown", () => {
    for (const value of [undefined, null, -1, 1.5, "0"]) expect(relatedMediaVisible(value, false)).toBe(true);
  });
  it("offers the menu action only to editors of a title known to have no links", () => {
    expect(offerRelatedMediaLink(0, true)).toBe(true);
    expect(offerRelatedMediaLink(0, false)).toBe(false);
    expect(offerRelatedMediaLink(3, true)).toBe(false);
    expect(offerRelatedMediaLink(undefined, true)).toBe(false);
  });
});
