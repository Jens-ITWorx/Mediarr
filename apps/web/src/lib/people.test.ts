import { describe, expect, it } from "vitest";
import { linkablePersonName, makerSiblings, paletteSearchesPeople, parsePeople, parsePersonProfile, personHref } from "./people.js";

describe("SN047 people in the palette", () => {
  it("parses hits and drops unknown roles; a malformed answer is no answer", () => {
    expect(parsePeople({ people: [{ name: "Frank Herbert", roles: ["author", "director"] }] })).toEqual([{ name: "Frank Herbert", roles: ["author"] }]);
    expect(parsePeople({ people: [{ name: "X", roles: ["director"] }] })).toBeNull();
    expect(parsePeople({})).toBeNull();
  });

  it("searches people from two characters, never in a settings or video scope", () => {
    expect(paletteSearchesPeople(null, "vi")).toBe(true);
    expect(paletteSearchesPeople(null, "v")).toBe(false);
    expect(paletteSearchesPeople("book", "herbert")).toBe(true);
    expect(paletteSearchesPeople("settings", "herbert")).toBe(false);
    expect(paletteSearchesPeople("movie", "villeneuve")).toBe(false);
  });
});

describe("SN110 person links", () => {
  it("addresses a person by an encoded search value", () => {
    expect(personHref(" Scott Brick ")).toBe("/person?name=Scott%20Brick");
    expect(linkablePersonName("  ")).toBeNull();
    expect(linkablePersonName("x".repeat(201))).toBeNull();
  });

  it("parses a profile and fails closed on a bad role", () => {
    const profile = { name: "Frank Herbert", truncated: false, books: [{ id: "w1", title: "Dune", year: 1965 }], audiobooks: [{ id: "a1", title: "Dune", role: "author" }], artists: [] };
    expect(parsePersonProfile(profile)?.books[0]?.year).toBe(1965);
    expect(parsePersonProfile({ ...profile, audiobooks: [{ id: "a1", title: "Dune", role: "cast" }] })).toBeNull();
    expect(parsePersonProfile({ ...profile, truncated: "no" })).toBeNull();
  });
});

describe("SN061 breadcrumb siblings", () => {
  it("lists the maker's other titles and marks the current one", () => {
    const profile = {
      name: "F",
      truncated: false,
      books: [{ id: "w1", title: "Dune", year: 1965 }, { id: "w2", title: "Dune Messiah", year: null }],
      audiobooks: [{ id: "a1", title: "Dune", role: "author" as const }, { id: "a2", title: "Other", role: "narrator" as const }],
      artists: [],
    };
    expect(makerSiblings(profile, "book", "w1")).toEqual([
      { label: "Dune (1965)", href: "/books/w1", current: true },
      { label: "Dune Messiah", href: "/books/w2", current: false },
    ]);
    expect(makerSiblings(profile, "audiobook", "a1")).toEqual([{ label: "Dune", href: "/audiobooks/a1", current: true }]);
  });
});
