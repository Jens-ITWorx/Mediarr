import { expect, it } from "vitest";
import { NamingEngine } from "@mediarr/naming";
import { bookImportNamingRevision } from "./import-naming.js";

const templates = { authorFolder: "{Author}", bookFile: "{Title}" };

it("uses a versioned Book namespace with a stable key order", () => {
  const revision = bookImportNamingRevision(templates);
  expect(revision).toMatch(/^book-naming:v1:[a-f0-9]{64}$/);
  expect(bookImportNamingRevision({ bookFile: "{Title}", authorFolder: "{Author}" })).toBe(
    revision
  );
});

it("binds verbatim templates even when sanitization produces the same destination", () => {
  const changed = { ...templates, bookFile: " {Title} " };
  const context = { author: "Author", title: "Book", extension: ".epub" };
  expect(new NamingEngine({ templates }).book(context).fullPath("/library")).toBe(
    new NamingEngine({ templates: changed }).book(context).fullPath("/library")
  );
  expect(bookImportNamingRevision(changed)).not.toBe(bookImportNamingRevision(templates));
  expect(bookImportNamingRevision({ ...templates, authorFolder: "Managed {Author}" })).not.toBe(
    bookImportNamingRevision(templates)
  );
});

it.each(["{UnknownBookToken}", " ", "bad\u0000", "x".repeat(1001)])(
  "does not issue a witness for invalid templates: %s",
  (bookFile) => {
    expect(() => bookImportNamingRevision({ ...templates, bookFile })).toThrow(/review/i);
  }
);
