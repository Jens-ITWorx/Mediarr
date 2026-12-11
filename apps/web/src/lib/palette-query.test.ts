import { describe, expect, it } from "vitest";
import { PALETTE_RECALL_MS, groupHeadings, highlightMatch, noResultTargets, notFoundSearchTerm, paletteParam, opensInNewContext, pageFilterTarget, paletteDomains, paletteKeepsNav, palettePrivateAllowed, parsePaletteQuery, paletteSearchesLibrary, quickPickIndex, recalledPaletteQuery } from "./palette-query.js";

describe("private palette entries (SN045)", () => {
  it("parses the explicit p prefix as a private scope that never searches the library", () => {
    expect(parsePaletteQuery("p scene")).toEqual({ scope: "private", text: "scene" });
    expect(parsePaletteQuery("pdune")).toEqual({ scope: null, text: "pdune" });
    expect(paletteSearchesLibrary({ scope: "private", text: "scene" })).toBe(false);
  });
  it("shows a private entry only after the prefix and only for a known Adult session", () => {
    expect(palettePrivateAllowed(null, "adult", true)).toBe(false);
    expect(palettePrivateAllowed("private", "adult", true)).toBe(true);
    expect(palettePrivateAllowed("private", "adult", undefined)).toBe(false);
    expect(palettePrivateAllowed("private", "adult", false)).toBe(false);
    expect(palettePrivateAllowed("private", undefined, true)).toBe(false);
    expect(palettePrivateAllowed(null, undefined, false)).toBe(true);
  });
  it("never recalls a private search", () => {
    expect(recalledPaletteQuery({ query: "p scene", at: 1000 }, 2000)).toBe("");
    expect(recalledPaletteQuery({ query: "dune", at: 1000 }, 2000)).toBe("dune");
  });
});

describe("palette seeds (SN063, SN052)", () => {
  it("reads the words left in a lost address", () => {
    expect(notFoundSearchTerm("/movies/blade-runner-2049")).toBe("blade runner 2049");
    expect(notFoundSearchTerm("/films/Am%C3%A9lie")).toBe("Amélie");
    expect(notFoundSearchTerm("/movie/0b7c6f2e-1d3a-4c5b-9e8f-112233445566")).toBe("movie");
    expect(notFoundSearchTerm("/series/12345")).toBe("series");
    expect(notFoundSearchTerm("/")).toBe("");
    expect(notFoundSearchTerm("/x/%E0%A4%A")).toBe("");
  });
  it("takes the palette query from the address", () => {
    expect(paletteParam("?palette=dune")).toBe("dune");
    expect(paletteParam("?palette=%20the%20bear%20")).toBe("the bear");
    expect(paletteParam("?palette=")).toBeNull();
    expect(paletteParam("")).toBeNull();
  });
});

describe("palette next steps (SN041, SN042, SN049, SN038)", () => {
  it("offers the page's own filter only on a library list", () => {
    expect(pageFilterTarget("/movies", " dune ")).toEqual({ to: "/movies?q=dune", scope: "movie" });
    expect(pageFilterTarget("/series/", "the bear")).toEqual({ to: "/series?q=the%20bear", scope: "series" });
    expect(pageFilterTarget("/movies", "  ")).toBeNull();
    expect(pageFilterTarget("/calendar", "dune")).toBeNull();
    expect(pageFilterTarget("/movie/abc", "dune")).toBeNull();
  });
  it("turns an empty result into a search to add", () => {
    expect(noResultTargets("x")).toEqual([]);
    expect(noResultTargets("dune & co").map((target) => target.to)).toEqual(["/movies?q=dune%20%26%20co", "/series?q=dune%20%26%20co"]);
  });
  it("reads Alt+digit by physical key", () => {
    const key = (code: string, extra: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {}) =>
      quickPickIndex({ altKey: true, ctrlKey: false, metaKey: false, code, ...extra });
    expect(key("Digit1")).toBe(0);
    expect(key("Numpad9")).toBe(8);
    expect(key("Digit0")).toBeNull();
    expect(key("KeyA")).toBeNull();
    expect(key("Digit2", { altKey: false })).toBeNull();
    expect(key("Digit2", { ctrlKey: true })).toBeNull();
  });
  it("leaves modified and middle clicks to the browser", () => {
    const click = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false };
    expect(opensInNewContext(click)).toBe(false);
    expect(opensInNewContext({ ...click, button: 1 })).toBe(true);
    expect(opensInNewContext({ ...click, ctrlKey: true })).toBe(true);
    expect(opensInNewContext({ ...click, metaKey: true })).toBe(true);
    expect(opensInNewContext({ ...click, shiftKey: true })).toBe(true);
  });
});

describe("command palette prefixes (SN036)", () => {
  it("reads a one-letter prefix followed by a space", () => {
    expect(parsePaletteQuery("f dune")).toEqual({ scope: "movie", text: "dune" });
    expect(parsePaletteQuery("S  the wire ")).toEqual({ scope: "series", text: "the wire" });
    expect(parsePaletteQuery("m abba")).toEqual({ scope: "music", text: "abba" });
    expect(parsePaletteQuery("b dune")).toEqual({ scope: "book", text: "dune" });
    expect(parsePaletteQuery("# indexers")).toEqual({ scope: "settings", text: "indexers" });
    expect(parsePaletteQuery("#")).toEqual({ scope: "settings", text: "" });
  });
  it("leaves ordinary words alone", () => {
    expect(parsePaletteQuery("fargo")).toEqual({ scope: null, text: "fargo" });
    expect(parsePaletteQuery("f")).toEqual({ scope: null, text: "f" });
    expect(parsePaletteQuery("x files")).toEqual({ scope: null, text: "x files" });
  });
  it("maps scopes to library domains and navigation", () => {
    expect(paletteDomains("music")).toBe("album");
    expect(paletteDomains("book")).toBe("book,audiobook");
    expect(paletteDomains(null)).toBeNull();
    expect(paletteKeepsNav("settings", "/indexers")).toBe(true);
    expect(paletteKeepsNav("settings", "/movies")).toBe(false);
    expect(paletteKeepsNav("movie", "/movies")).toBe(false);
    expect(paletteKeepsNav(null, "/movies")).toBe(true);
    expect(paletteSearchesLibrary({ scope: "settings", text: "indexers" })).toBe(false);
    expect(paletteSearchesLibrary({ scope: "movie", text: "du" })).toBe(true);
  });
});

describe("palette remembers the last search briefly (SN039)", () => {
  it("offers it again within five minutes and not after", () => {
    expect(recalledPaletteQuery({ query: "dune", at: 1_000 }, 1_000 + PALETTE_RECALL_MS)).toBe("dune");
    expect(recalledPaletteQuery({ query: "dune", at: 1_000 }, 1_001 + PALETTE_RECALL_MS)).toBe("");
    expect(recalledPaletteQuery({ query: "  ", at: 1_000 }, 1_000)).toBe("");
    expect(recalledPaletteQuery(null, 1_000)).toBe("");
  });
});

describe("highlighted letters (VI116)", () => {
  it("marks the typed letters, ignoring case and accents", () => {
    expect(highlightMatch("Dune (1984)", "dun")).toEqual([
      { text: "Dun", hit: true },
      { text: "e (1984)", hit: false },
    ]);
    expect(highlightMatch("Amélie", "meli")).toEqual([
      { text: "A", hit: false },
      { text: "méli", hit: true },
      { text: "e", hit: false },
    ]);
  });
  it("leaves the label whole when nothing matches or nothing is typed", () => {
    expect(highlightMatch("Downloads", "agnda")).toEqual([{ text: "Downloads", hit: false }]);
    expect(highlightMatch("Downloads", " ")).toEqual([{ text: "Downloads", hit: false }]);
  });
});


describe("palette group headings (SN046)", () => {
  it("draws a heading where a group starts", () => {
    expect(groupHeadings(["page", "nav", "nav", "setting", "movie", "series"])).toEqual(["navigation", null, null, "settings", "library", null]);
    expect(groupHeadings([])).toEqual([]);
    expect(groupHeadings(["movie"])).toEqual(["library"]);
  });
});