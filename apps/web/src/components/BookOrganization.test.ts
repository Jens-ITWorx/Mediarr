import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BookOrganization } from "./BookOrganization.js";

describe("Book organization entry", () => {
  it("names the icon button without an absolutely positioned label escaping a scrolled table", () => {
    const html = renderToStaticMarkup(
      createElement(BookOrganization, {
        workId: "11111111-1111-4111-8111-111111111111",
        editionId: "22222222-2222-4222-8222-222222222222",
        editionLabel: "Original Edition - EPUB",
        asset: {
          format: "epub",
          partNumber: null,
          file: { id: "33333333-3333-4333-8333-333333333333", path: "/books/Novel.epub" },
        },
        ebook: true,
        detailReady: true,
      })
    );
    expect(html).toContain('aria-label="Organize Novel.epub for Original Edition - EPUB"');
    expect(html).toContain('>Organize Book file<');
    expect(html).not.toContain("sr-only");
  });
});
