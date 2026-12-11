import { describe, expect, it } from "vitest";
import { bookAddInput } from "./book-add-input.js";

describe("Book Add identifier input", () => {
  it.each(["0-306-40615-2", "0306406152", "ISBN-10: 0306406152", "ISBN 13: 9780306406157", "ISBN13: 9780306406157", "ISBN: 9780306406157"])("normalizes valid ISBNs for work search: %s", input => {
    expect(bookAddInput(input)).toEqual({ kind: "isbn", isbn: "9780306406157", query: "isbn:9780306406157" });
  });
  it.each(["https://openlibrary.org/isbn/9780140328721", "http://openlibrary.org/isbn/9780140328721.json?utm_source=fixture", "openlibrary.org/isbn/9780140328721/", "//openlibrary.org/isbn/9780140328721"])("extracts only ISBN from an allowed URL: %s", input => {
    expect(bookAddInput(input)).toEqual({ kind: "isbn", isbn: "9780140328721", query: "isbn:9780140328721" });
  });
  it.each(["9780140328722", "ISBN: wrong", "1234567890", "https://openlibrary.org/isbn/9780140328722"])("does not dispatch invalid ISBNs: %s", input => {
    expect(bookAddInput(input)).toEqual({ kind: "invalid-isbn", query: null });
  });
  it.each(["https://openlibrary.org.evil.test/isbn/9780140328721", "https://user:pass@openlibrary.org/isbn/9780140328721", "https://goodreads.com/author/show/123", "https://goodreads.com.evil.test/book/show/123", "https://openlibrary.org/authors/OL1A", "www.example.com/path", "user:pass@openlibrary.org/isbn/9780140328721", "file:///fixture", "javascript:alert(1)"])("never fetches or guesses a pasted URL identity: %s", input => {
    expect(bookAddInput(input)).toEqual({ kind: "unsupported-link", query: null });
  });
  it.each([
    ["https://openlibrary.org/works/OL45804W", { kind: "work-key", id: "OL45804W", query: 'key:"/works/OL45804W"' }],
    ["openlibrary.org/works/OL45804W/Fantastic_Mr_Fox", { kind: "work-key", id: "OL45804W", query: 'key:"/works/OL45804W"' }],
    ["https://openlibrary.org/books/OL7353617M", { kind: "edition-key", id: "OL7353617M", query: "edition_key:OL7353617M" }],
    ["https://goodreads.com/book/show/123", { kind: "goodreads", id: "123", query: "id_goodreads:123" }],
    ["www.goodreads.com/book/show/6327.The_Witches", { kind: "goodreads", id: "6327", query: "id_goodreads:6327" }],
    ["//goodreads.com/book/show/5907-the-hobbit", { kind: "goodreads", id: "5907", query: "id_goodreads:5907" }],
  ])("OM025: searches an exact work, edition or Goodreads id from %s", (input, expected) => {
    expect(bookAddInput(input)).toEqual(expected);
  });
  it("keeps ordinary title/author search, including numeric titles", () => {
    expect(bookAddInput("  Dune Frank Herbert ")).toEqual({ kind: "text", query: "Dune Frank Herbert" });
    expect(bookAddInput("1984")).toEqual({ kind: "text", query: "1984" });
  });
});
