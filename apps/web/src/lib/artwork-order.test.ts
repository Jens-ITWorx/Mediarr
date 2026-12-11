import { describe, expect, it } from "vitest";
import { isLowResolution, orderArtworkByLanguage } from "./artwork-order.js";

describe("artwork order", () => {
  it("puts the reader's language first, then textless, then English", () => {
    const list = [
      { id: "en1", language: "en" },
      { id: "de", language: "de" },
      { id: "none", language: null },
      { id: "nl", language: "nl" },
      { id: "en2", language: "en" },
    ];
    expect(orderArtworkByLanguage(list, "nl").map((c) => c.id)).toEqual(["nl", "none", "en1", "en2", "de"]);
    expect(orderArtworkByLanguage(list, "en").map((c) => c.id)).toEqual(["en1", "en2", "none", "de", "nl"]);
  });

  it("marks artwork under 500 px wide", () => {
    expect(isLowResolution(342)).toBe(true);
    expect(isLowResolution(500)).toBe(false);
    expect(isLowResolution(null)).toBe(false);
  });
});
