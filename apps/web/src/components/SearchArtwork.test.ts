import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SearchArtwork } from "./SearchArtwork.js";
import { PosterCard, DetailHero } from "./ui/index.js";

describe("provider artwork rendering", () => {
  it("renders the server-issued same-origin search URL without replacing it with a CDN URL", () => {
    const url = "/api/v1/artwork/search/opaque-provider-result";
    const html = renderToStaticMarkup(createElement(SearchArtwork, { url }));
    expect(html).toContain(`src="${url}"`);
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('alt=""');
  });
  it("does not invent an image for providers without artwork", () => {
    const html = renderToStaticMarkup(createElement(SearchArtwork, { url: null }));
    expect(html).not.toContain("<img");
    expect(html).toContain("No artwork available");
  });
  it("renders local library artwork in grid and detail surfaces", () => {
    const posterUrl = "/api/v1/artwork/poster/local-identity";
    expect(
      renderToStaticMarkup(createElement(PosterCard, { title: "Local title", posterUrl }))
    ).toContain(`src="${posterUrl}"`);
    expect(
      renderToStaticMarkup(createElement(DetailHero, { title: "Local title", posterUrl }))
    ).toContain(`src="${posterUrl}"`);
  });
});
