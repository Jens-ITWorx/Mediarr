import { describe, expect, it } from "vitest";
import { canonicalBookIsbn } from "./book-isbn.js";
import { canonicalBookIsbn as legacy } from "../../books/src/isbn.js";

describe("shared Book ISBN comparison key", () => {
  it.each([
    "0441013597",
    "0-441-01359-7",
    "9780441013593",
    "978-0-441-01359-3",
    " 978 0441013593 ",
  ])("preserves canonical equivalence for %s", (value) => {
    expect(canonicalBookIsbn(value)).toBe("9780441013593");
  });
  it("preserves X, 979 and the old function export", () => {
    expect(canonicalBookIsbn("080442957x")).toBe("9780804429573");
    expect(canonicalBookIsbn("9791234567896")).toBe("9791234567896");
    expect(legacy).toBe(canonicalBookIsbn);
  });
  it.each([
    null,
    undefined,
    "",
    " ",
    "not-an-isbn",
    "9780441013594",
    "0441013598",
    "9770441013594",
    "9780441013593-9999",
    "9780441013593\n",
    "9780441013593\u0085",
  ])("does not turn invalid or absent %s into a key", (value) =>
    expect(canonicalBookIsbn(value)).toBeNull()
  );
});
