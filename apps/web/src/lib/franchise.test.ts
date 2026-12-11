import { describe, expect, it } from "vitest";
import { addMissingHref, franchiseHref, groupFranchise, parseFranchise } from "./franchise.js";

describe("SN108 franchise page", () => {
  it("parses items and collections and drops unsafe routes", () => {
    const parsed = parseFranchise({
      truncated: false,
      items: [{ ref: "movie:1", title: "Dune", route: "//evil" }],
      collections: [{ id: "c1", title: "Dune", members: [{ title: "Dune: Part Two", year: 2024, route: null, inLibrary: false }] }],
    });
    expect(parsed?.items[0]?.route).toBeNull();
    expect(parsed?.collections[0]?.members[0]?.inLibrary).toBe(false);
    expect(parseFranchise({ items: [], collections: [] })).toBeNull();
    expect(parseFranchise({ truncated: false, items: [{ ref: "movie:1" }], collections: [] })).toBeNull();
  });

  it("groups by media kind in a fixed order", () => {
    const groups = groupFranchise([
      { ref: "artist:a", title: "Hans Zimmer", route: "/music/artists/a" },
      { ref: "book-work:b", title: "Dune", route: "/books/b" },
      { ref: "movie:m", title: "Dune", route: "/movie/m" },
    ]);
    expect(groups.map((group) => group.kind)).toEqual(["movie", "book", "artist"]);
  });

  it("SN107: a missing part opens the add flow of its own library with the title", () => {
    expect(addMissingHref("movie", " Dune: Part Two ")).toBe("/movies?q=Dune%3A%20Part%20Two#add");
    expect(addMissingHref("anime", "X")).toBe("/series?q=X#add");
  });

  it("addresses a franchise by its starting title", () => {
    expect(franchiseHref("movie:1")).toBe("/franchise?ref=movie%3A1");
  });
});
