import { expect, it } from "vitest";
import { bookTranslationCreditsPayload, readBookEditionFacts, readBookEditionFileMatches } from "./book-edition-facts.js";

const editionFacts = {
  publisher: "Edition publisher", publishDate: "2001-01-01", year: 2001, pageCount: 320,
  coverUrl: null, originalTitle: "Original novel", translators: ["Recorded translator"],
  revision: "a".repeat(64), sourceProvider: "openlibrary", fetchedAt: "2026-11-16T09:00:00.000Z",
};
it("keeps edition-specific bibliography distinct from missing or malformed evidence", () => {
  expect(readBookEditionFacts(editionFacts)?.translators).toEqual(["Recorded translator"]);
  expect(readBookEditionFacts(undefined)).toBeNull();
  expect(readBookEditionFacts({ ...editionFacts, revision: "old" })).toBeNull();
  expect(readBookEditionFacts({ ...editionFacts, pageCount: -2 })).toBeNull();
  expect(readBookEditionFacts({ ...editionFacts, translators: "untyped contribution" })).toBeNull();
});

it("records explicit credit names and keeps empty unknown, refusing duplicate or oversized drafts", () => {
  expect(bookTranslationCreditsPayload(" Original ", " Alice\r\nBob ", editionFacts.revision)).toEqual({ originalTitle: "Original", translators: ["Alice", "Bob"], expectedRevision: editionFacts.revision });
  expect(bookTranslationCreditsPayload("", "\n", editionFacts.revision)?.translators).toBeNull();
  expect(bookTranslationCreditsPayload("", "Alice\n Alice", editionFacts.revision)).toBeNull();
  expect(bookTranslationCreditsPayload("x".repeat(500), "n".repeat(200), editionFacts.revision)).not.toBeNull();
  expect(bookTranslationCreditsPayload("x".repeat(501), "", editionFacts.revision)).toBeNull();
  expect(bookTranslationCreditsPayload("", "n".repeat(201), editionFacts.revision)).toBeNull();
  expect(bookTranslationCreditsPayload("", Array.from({ length: 33 }, (_, index) => `Name ${index}`).join("\n"), editionFacts.revision)).toBeNull();
  expect(bookTranslationCreditsPayload("", "", "stale")).toBeNull();
  expect(bookTranslationCreditsPayload("title\u0000", "", editionFacts.revision)).toBeNull();
});

it("accepts only the current authenticated edition cover, never external or mismatched artwork", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  const value = { ...editionFacts, coverUrl: `/api/v1/books/editions/${id}/cover?v=${editionFacts.revision}` };
  expect(readBookEditionFacts(value, id)?.coverUrl).toBe(value.coverUrl);
  expect(readBookEditionFacts(value, "other-edition")).toBeNull();
  expect(readBookEditionFacts({ ...value, coverUrl: "https://provider.invalid/cover.jpg" }, id)).toBeNull();
  expect(readBookEditionFacts({ ...value, revision: "b".repeat(64) }, id)).toBeNull();
  expect(readBookEditionFileMatches(["epub"])).toEqual(["epub"]);
  expect(readBookEditionFileMatches("epub")).toEqual([]);
  expect(readBookEditionFileMatches(["epub", "guessed"])).toEqual([]);
});
