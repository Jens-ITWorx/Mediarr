import { expect, it } from "vitest";
import { bookDocumentSize, readBookDocumentFacts } from "./book-document-facts.js";
const facts = { status: "verified", format: "epub", pageCount: 12, pageCountSource: "epub-page-list", drm: { status: "clear", evidence: "epub-no-resource-encryption" }, checkedAt: "2026-11-16T00:00:00.000Z", reason: null };
it("accepts only explicit file-page and format-specific protection evidence", () => {
  expect(readBookDocumentFacts(facts, "epub")?.pageCount).toBe(12);
  expect(readBookDocumentFacts(facts, "pdf")).toBeNull();
  expect(readBookDocumentFacts({ ...facts, pageCountSource: null }, "epub")).toBeNull();
  expect(readBookDocumentFacts({ ...facts, pageCountSource: "pdf-page-tree" }, "epub")).toBeNull();
  expect(readBookDocumentFacts({ ...facts, drm: { status: "clear", evidence: null } }, "epub")).toBeNull();
  expect(readBookDocumentFacts({ ...facts, drm: { status: "clear", evidence: "epub-resource-encryption" } }, "epub")).toBeNull();
  expect(readBookDocumentFacts({ ...facts, status: "unknown" }, "epub")).toBeNull();
  expect(readBookDocumentFacts({ ...facts, pageCount: null, pageCountSource: null, reason: "epub-pagination-unavailable" }, "epub")?.pageCount).toBeNull();
});
it("keeps absent, invalid and null safe size evidence unknown while preserving a proven zero", () => {
  expect(bookDocumentSize(null)).toBeNull(); expect(bookDocumentSize(undefined)).toBeNull(); expect(bookDocumentSize("123")).toBeNull();
  expect(bookDocumentSize(-1)).toBeNull(); expect(bookDocumentSize(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
  expect(bookDocumentSize(0)).toBe(0); expect(bookDocumentSize(123)).toBe(123);
});
