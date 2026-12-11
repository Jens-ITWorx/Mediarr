import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BookEditionChooser } from "./BookEditionChooser.js";
const editionFacts = {
  publisher: "Edition publisher", publishDate: "2001-01-01", year: 2001, pageCount: 320,
  coverUrl: null, originalTitle: "Original novel", translators: ["Recorded translator"],
  revision: "a".repeat(64), sourceProvider: "openlibrary", fetchedAt: "2026-11-16T09:00:00.000Z",
};

it("offers current editions as labelled native radios and never invents missing edition facts", () => {
  const html = renderToStaticMarkup(createElement(BookEditionChooser, {
    editions: [{ id: "edition-1", editionName: "Dutch edition", isbn: "9780306406157", language: "nl", assets: [{ format: "epub" }, { format: "pdf" }] }],
    value: "edition-1", label: "Dutch edition", targetLabel: "EPUB edition binding", format: "epub", disabled: true, onChange() {},
  }));
  expect(html).toContain('aria-label="EPUB edition binding"');
  expect(html).toContain('<fieldset disabled=""');
  expect(html).toContain('type="radio"');
  expect(html).toContain('checked="" value="edition-1"');
  expect(html).toContain("EPUB / PDF");
  expect(html).toContain("Publisher: Unknown");
  expect(html).not.toContain("Fits your file");
});

it("keeps a missing binding explicit instead of silently selecting any edition", () => {
  const html = renderToStaticMarkup(createElement(BookEditionChooser, {
    editions: [], value: "foreign-edition", label: "Unavailable", targetLabel: "PDF edition binding", format: "pdf", disabled: false, onChange() {},
  }));
  expect(html).toContain("The bound edition is no longer available");
  expect(html).not.toContain('checked=""');
  expect(html).not.toContain("foreign-edition");
});

it("shows source-bound bibliography and only marks a unique current format/file match", () => {
  const edition = { id: "one", editionName: "Translation", isbn: null, language: "nl", assets: [{ format: "epub" }], matchingFileFormats: ["epub"], bibliographicFacts: editionFacts };
  const render = (editions: typeof edition[]) => renderToStaticMarkup(createElement(BookEditionChooser, {
    editions, value: null, label: "Any", targetLabel: "EPUB edition binding", format: "epub", disabled: false, onChange() {},
  }));
  const html = render([edition]);
  expect(html).toContain("Edition publisher");
  expect(html).toContain("Original novel");
  expect(html).toContain("Recorded translator");
  expect(html).toContain("Fits your file");
  expect(render([edition, { ...edition, id: "two" }])).not.toContain("Fits your file");
});
