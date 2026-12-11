import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NewsletterBlocks, NewsletterReadingFacts } from "./NewsletterIssueReader.js";
import { PeriodicalCoverGrid } from "./PeriodicalCoverGrid.js";
import type { NewsletterReading } from "../lib/newsletter-reader.js";
const id = "11111111-2222-4333-8444-555555555555";
it("renders feed text as ordinary nodes, grouped lists, safe external links and proxy images", () => {
  const html = renderToStaticMarkup(createElement(NewsletterBlocks, { blocks: [{ kind: "heading", runs: [{ text: "<script>literal</script>", href: null }] }, { kind: "list-item", runs: [{ text: "First", href: null }] }, { kind: "list-item", runs: [{ text: "Second", href: "https://example.com/article" }] }, { kind: "quote", runs: [{ text: "Quote", href: null }] }, { kind: "image", src: `/api/v1/artwork/search/${id}`, alt: "Photo" }] }));
  expect(html).toContain("&lt;script&gt;literal&lt;/script&gt;"); expect(html).not.toContain("<script>"); expect(html.match(/<ul /g)?.length).toBe(1); expect(html.match(/<li /g)?.length).toBe(2); expect(html).toContain('rel="noopener noreferrer"'); expect(html).toContain('target="_blank"'); expect(html).toContain(`/api/v1/artwork/search/${id}`);
});
it("labels summaries, truncation and omitted images without a full-article or presence claim", () => {
  const reading: NewsletterReading = { publicationId: id, issueId: id, title: "Newsletter", publishedAt: null, status: "incomplete", source: "atom-summary", reasonCode: null, blocks: [{ kind: "paragraph", runs: [{ text: "Excerpt", href: null }] }], truncated: true, imagesOmitted: 1, limits: { feedBytes: 2097152, inputBytes: 262144, textBytes: 131072, blocks: 500, runs: 2000, images: 24, urlBytes: 131072, outputBytes: 524288 } };
  const html = renderToStaticMarkup(createElement(NewsletterReadingFacts, { reading })); expect(html).toContain("Atom feed summary"); expect(html).toContain("full article webpage is not fetched"); expect(html).toContain("This view is incomplete"); expect(html).toContain("1 feed images were omitted");
  const unavailable = { ...reading, status: "unavailable" as const, blocks: [], reasonCode: "issue-not-in-current-feed" }; expect(renderToStaticMarkup(createElement(NewsletterReadingFacts, { reading: unavailable }))).toContain("not used as a fallback");
});
it("gives grid cards explicit keyboard/touch read buttons while preserving the passive grid when no callback exists", () => {
  const props = { issues: [{ identityId: id, title: "Issue", publishedAt: null, fileAssetId: null, wanted: false, monitored: true }] };
  const active = renderToStaticMarkup(createElement(PeriodicalCoverGrid, { ...props, onReadIssue: () => {}, readDisabled: true })); expect(active).toContain('aria-label="View feed content for Issue"'); expect(active).toContain('disabled=""');
  const passive = renderToStaticMarkup(createElement(PeriodicalCoverGrid, props)); expect(passive).not.toContain('aria-label="View feed content for Issue"');
});
