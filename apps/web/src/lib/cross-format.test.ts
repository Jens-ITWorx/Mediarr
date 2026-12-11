import { describe, expect, it } from "vitest";
import { crossFormatLinks } from "./cross-format.js";

describe("book and audiobook of the same work (SN106)", () => {
  it("links each audiobook edition from the book page", () => {
    expect(crossFormatLinks("audiobook", [{ id: "a-1" }, { id: "a-2" }])).toEqual([{ href: "/audiobooks/a-1" }, { href: "/audiobooks/a-2" }]);
    expect(crossFormatLinks("audiobook", [{ id: "../x" }, { id: 3 }, null])).toEqual([]);
    expect(crossFormatLinks("audiobook", undefined)).toEqual([]);
  });
  it("links the book page from the audiobook page only for a well-formed work", () => {
    expect(crossFormatLinks("book", { workId: "w-1" })).toEqual([{ href: "/books/w-1" }]);
    expect(crossFormatLinks("book", null)).toEqual([]);
    expect(crossFormatLinks("book", { workId: "" })).toEqual([]);
  });
});
