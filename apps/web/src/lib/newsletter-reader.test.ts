import { expect, it } from "vitest";
import { readNewsletterIssue, safeNewsletterLink } from "./newsletter-reader.js";
const id = "11111111-2222-4333-8444-555555555555";
function response() { return { publicationId: id, issueId: id, title: "Newsletter", publishedAt: "2026-11-16T12:00:00Z", status: "ready", source: "rss-content", reasonCode: null, blocks: [{ kind: "paragraph", runs: [{ text: "Safe text", href: null }] }], truncated: false, imagesOmitted: 0, limits: { feedBytes: 2097152, inputBytes: 262144, textBytes: 131072, blocks: 500, runs: 2000, images: 24, urlBytes: 131072, outputBytes: 524288 } }; }
it("binds the current publication/issue and distinguishes full, incomplete, summary and unavailable content", () => {
  expect(readNewsletterIssue(response(), id, id)?.status).toBe("ready"); expect(readNewsletterIssue(response(), "22222222-2222-4333-8444-555555555555", id)).toBeNull();
  expect(readNewsletterIssue({ ...response(), source: "rss-description", status: "incomplete", truncated: true }, id, id)?.source).toBe("rss-description");
  expect(readNewsletterIssue({ ...response(), blocks: [], status: "unavailable", reasonCode: "issue-not-in-current-feed" }, id, id)?.status).toBe("unavailable");
  expect(readNewsletterIssue({ ...response(), blocks: [] }, id, id)).toBeNull(); expect(readNewsletterIssue({ ...response(), truncated: true }, id, id)).toBeNull();
});
it("accepts only explicit HTTP(S) links and authenticated own image proxies", () => {
  for (const href of ["javascript:alert(1)", "data:text/html,x", "https://user:pass@example.com/", "//example.com/"]) expect(safeNewsletterLink(href)).toBe(false);
  expect(safeNewsletterLink("https://example.com/article")).toBe(true);
  expect(readNewsletterIssue({ ...response(), blocks: [{ kind: "image", src: "https://example.com/track.png", alt: "External" }] }, id, id)).toBeNull();
  expect(readNewsletterIssue({ ...response(), blocks: [{ kind: "image", src: `/api/v1/artwork/search/${id}`, alt: "Photo" }] }, id, id)).not.toBeNull();
  expect(readNewsletterIssue({ ...response(), blocks: [{ kind: "html", html: "<script>unsafe()</script>" }] }, id, id)).toBeNull();
});
it("enforces UTF-8 text, cumulative URL, image and whole-response safety budgets", () => {
  expect(readNewsletterIssue({ ...response(), blocks: [{ kind: "paragraph", runs: [{ text: "é".repeat(65537), href: null }] }] }, id, id)).toBeNull();
  expect(readNewsletterIssue({ ...response(), blocks: [{ kind: "paragraph", runs: Array.from({ length: 40 }, () => ({ text: "Link", href: "https://example.com/" + "a".repeat(4000) })) }] }, id, id)).toBeNull();
  expect(readNewsletterIssue({ ...response(), imagesOmitted: 25 }, id, id)).toBeNull();
  expect(readNewsletterIssue({ ...response(), extra: "x".repeat(1024 * 1024) }, id, id)).toBeNull();
});
