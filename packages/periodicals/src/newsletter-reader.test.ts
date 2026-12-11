import { expect, it } from "vitest";
import { parsePeriodicalFeed } from "./feed.js";
import { newsletterReaderBlocks, NEWSLETTER_READER_LIMITS } from "./newsletter-reader.js";
it("reads real embedded RSS/Atom content only when explicitly requested, retaining GUID and literal text semantics", () => {
  const rss = `<rss><channel><title>Letters</title><item><guid>exact-1</guid><title>One</title><content:encoded><![CDATA[<h2>A &amp; B</h2><p>News<img src="/photo.jpg"/></p>]]></content:encoded></item></channel></rss>`;
  expect(parsePeriodicalFeed(rss).items[0]?.readingContent).toBeUndefined();
  expect(parsePeriodicalFeed(rss, { includeReadingContent: true }).items[0]).toMatchObject({
    guid: "exact-1",
    readingContent: {
      format: "html",
      source: "rss-content",
      body: '<h2>A &amp; B</h2><p>News<img src="/photo.jpg"/></p>',
    },
  });
  for (const [type, raw, expected] of [
    ["html", "&lt;p&gt;Hello &amp;amp; welcome&lt;/p&gt;", "<p>Hello &amp; welcome</p>"],
    [
      "xhtml",
      '<div xmlns="http://www.w3.org/1999/xhtml"><p>First</p><p>Second</p></div>',
      '<div xmlns="http://www.w3.org/1999/xhtml"><p>First</p><p>Second</p></div>',
    ],
    ["text", "&lt;b&gt;literal&lt;/b&gt;", "<b>literal</b>"],
  ] as const) {
    const [item] = parsePeriodicalFeed(
      `<feed><entry><id>exact-1</id><title>One</title><content type="${type}">${raw}</content></entry></feed>`,
      { includeReadingContent: true }
    ).items;
    expect(item?.readingContent).toMatchObject({
      format: type === "text" ? "text" : "html",
      body: expected,
    });
  }
  expect(
    parsePeriodicalFeed(
      `<rss><channel><item><guid>fallback</guid><content:encoded/><description>Actual summary</description></item></channel></rss>`,
      { includeReadingContent: true }
    ).items[0]?.readingContent
  ).toMatchObject({ source: "rss-description", body: "Actual summary" });
  const large = parsePeriodicalFeed(
    `<rss><channel><item><guid>exact</guid><description>${"a".repeat(262145)}</description></item></channel></rss>`,
    { includeReadingContent: true }
  ).items[0];
  expect(large?.readingUnavailable).toBe("body-too-large");
  expect(large?.readingContent).toBeUndefined();
});
it("projects inert typed blocks and bounded images; untrusted active markup, URLs, styles and handlers never reach a browser as HTML", () => {
  const result = newsletterReaderBlocks(
    {
      format: "html",
      body: `<h1>Hello &amp; welcome</h1><p>Text <a href="/story">story</a><a href="java&#x73;cript:alert(1)">safe text</a></p><img src="/photo.jpg" onerror="evil()" alt="Photo"><script>alert(1)</script><svg><foreignObject><img src="https://evil.invalid/a.jpg"></foreignObject></svg><style>evil css</style><iframe src="https://evil.invalid">hidden</iframe><img src="file:///etc/passwd"><img src="https://127.0.0.1/a.jpg">`,
    },
    "https://letters.example/feed?token=secret"
  );
  expect(result.blocks).toEqual([
    { kind: "heading", runs: [{ text: "Hello & welcome", href: null }] },
    {
      kind: "paragraph",
      runs: [
        { text: "Text ", href: null },
        { text: "story", href: "https://letters.example/story" },
        { text: "safe text", href: null },
      ],
    },
    { kind: "image", src: "https://letters.example/photo.jpg", alt: "Photo" },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/script|evil|onerror|token=secret|127\.0\.0\.1/);
  const text = newsletterReaderBlocks(
    { format: "text", body: "<img src='x'> literal\n\nSecond paragraph" },
    "https://letters.example/feed"
  );
  expect(text.blocks[0]).toMatchObject({
    kind: "paragraph",
    runs: [{ text: "<img src='x'> literal", href: null }],
  });
  const limited = newsletterReaderBlocks(
    {
      format: "html",
      body: Array.from(
        { length: 25 },
        (_, i) => `<img src="https://letters.example/${i}.jpg">`
      ).join(""),
    },
    "https://letters.example/feed"
  );
  expect(limited).toMatchObject({ truncated: true, images: 24 });
  expect(limited.blocks).toHaveLength(24);
  const flooded = newsletterReaderBlocks(
    {
      format: "html",
      body: Array.from({ length: 2000 }, (_, i) => `<a href="page${i}">x</a>`).join(""),
    },
    `https://letters.example/${"a".repeat(3000)}/feed`
  );
  expect(flooded.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(flooded.blocks))).toBeLessThanOrEqual(
    NEWSLETTER_READER_LIMITS.outputBytes
  );
  const bytes = newsletterReaderBlocks(
    { format: "text", body: "é".repeat(70000) },
    "https://letters.example/feed"
  );
  expect(bytes.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(bytes.blocks))).toBeLessThan(
    NEWSLETTER_READER_LIMITS.textBytes + 100
  );
});
