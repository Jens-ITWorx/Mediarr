import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BookDocumentFacts } from "./BookDocumentFacts.js";
const facts = { status: "verified", format: "pdf", pageCount: 3, pageCountSource: "pdf-page-tree", drm: { status: "detected", evidence: "pdf-password-required" }, checkedAt: "2026-11-16T00:00:00.000Z", reason: "pdf-password-required" };
it("shows per-file pages/size and an actual password warning without changing file presence or offering a bypass", () => {
  const html = renderToStaticMarkup(createElement(BookDocumentFacts, { format: "pdf", documentFacts: facts, sizeBytes: 1024 }));
  expect(html).toContain("3 recorded document pages"); expect(html).toContain("PDF page tree");
  expect(html).toContain("Recorded file size"); expect(html).toContain("PDF requires a password");
  expect(html).toContain("Its recorded presence is unchanged"); expect(html).not.toContain("<button");
});
it("never turns unknown evidence into zero pages or DRM clear, and qualifies supported clear checks", () => {
  const unknown = renderToStaticMarkup(createElement(BookDocumentFacts, { format: "epub", documentFacts: null, sizeBytes: null }));
  expect(unknown).toContain("Document page count unknown"); expect(unknown).toContain("DRM / encryption status unknown"); expect(unknown).toContain("Unknown");
  expect(unknown).not.toContain("0 recorded document pages"); expect(unknown).not.toContain("No encryption found");
  const clear = renderToStaticMarkup(createElement(BookDocumentFacts, { format: "epub", documentFacts: { ...facts, format: "epub", pageCount: null, pageCountSource: null, drm: { status: "clear", evidence: "epub-font-obfuscation-only" }, reason: "epub-pagination-unavailable" }, showSize: false }));
  expect(clear).toContain("not every possible commercial protection scheme"); expect(clear).toContain("Chapters, reflowed screens and provider page metadata are not counted"); expect(clear).not.toContain("Recorded file size");
});
