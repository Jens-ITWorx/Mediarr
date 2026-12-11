import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { podcastDescription, PodcastArtwork } from "./PodcastsPage.js";

describe("Podcast preview presentation", () => {
  it("preserves paragraph breaks and decodes feed entities without rendering HTML", () => {
    const text = podcastDescription(
      "<p>Science &amp; stories &#8212; today</p><p>Second<br/>line &quot;quoted&quot;</p><script>hidden()</script>"
    );
    expect(text).toBe('Science & stories — today\n\nSecond\nline "quoted"');
    const html = renderToStaticMarkup(
      createElement("p", null, podcastDescription('&lt;img src="https://example.com/x"&gt;Hello'))
    );
    expect(html).toBe("<p>Hello</p>");
  });
  it("ignores malformed numeric entities and keeps React escaping for leftover text", () => {
    expect(podcastDescription("&#999999999; &#xD800;")).toBe("� �");
    expect(
      renderToStaticMarkup(createElement("p", null, podcastDescription("A < B &amp; C")))
    ).toContain("A &lt; B &amp; C");
  });
  it("shows a visible placeholder and only loads same-origin artwork proxy URLs", () => {
    for (const url of [null, "https://example.com/feed.jpg", "//example.com/feed.jpg"]) {
      const html = renderToStaticMarkup(createElement(PodcastArtwork, { url }));
      expect(html).toContain("No artwork");
      expect(html).not.toContain("<img");
    }
    const html = renderToStaticMarkup(
      createElement(PodcastArtwork, { url: "/api/v1/artwork/search/fixture" })
    );
    expect(html).toContain('src="/api/v1/artwork/search/fixture"');
  });
});
