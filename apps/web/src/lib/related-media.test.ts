import { describe, expect, it } from "vitest";
import { parseRelationSuggestions } from "./related-media.js";

const MOVIE = "movie:11111111-2222-4333-8444-555555555555";
const ALBUM = "album:11111111-2222-4333-8444-666666666666";
const item = { ref: ALBUM, domain: "Album", title: "Composer — Arrival (Original Motion Picture Soundtrack)", route: "/music/artists/x" };

describe("suggested links (SN105)", () => {
  it("accepts suggestions that involve this item and name the other one", () => {
    const rows = parseRelationSuggestions({ suggestions: [{ fromRef: MOVIE, toRef: ALBUM, kind: "soundtrack", label: "Soundtrack", item }] }, MOVIE);
    expect(rows).toHaveLength(1);
    expect(parseRelationSuggestions({ suggestions: [] }, MOVIE)).toEqual([]);
  });
  it("refuses a suggestion about other items, an unknown kind or an unsafe route", () => {
    expect(() => parseRelationSuggestions({ suggestions: [{ fromRef: ALBUM, toRef: ALBUM, kind: "soundtrack", label: "x", item }] }, MOVIE)).toThrow();
    expect(() => parseRelationSuggestions({ suggestions: [{ fromRef: MOVIE, toRef: ALBUM, kind: "delete", label: "x", item }] }, MOVIE)).toThrow();
    expect(() => parseRelationSuggestions({ suggestions: [{ fromRef: MOVIE, toRef: ALBUM, kind: "related", label: "x", item: { ...item, route: "//evil" } }] }, MOVIE)).toThrow();
    expect(() => parseRelationSuggestions(null, MOVIE)).toThrow();
  });
});
