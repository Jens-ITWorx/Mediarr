import { describe, expect, it } from "vitest";
import { buildOpml, classifyOpmlFeeds, feedKey, parseOpml } from "./podcast-opml.js";

const SAMPLE = `<?xml version="1.0"?>
<opml version="1.0"><head><title>Export</title></head><body>
  <outline text="Feeds">
    <outline type="rss" text="Show &amp; Tell" xmlUrl="https://example.org/feed.xml"/>
    <outline type="rss" title='Second' xmlUrl='http://Example.COM/pod/' />
    <outline type="rss" text="Dupe" xmlUrl="https://example.org/feed.xml/"/>
    <outline type="rss" text="Local" xmlUrl="file:///etc/passwd"/>
  </outline>
</body></opml>`;

describe("OM085 OPML import and export", () => {
  it("reads http(s) feeds with titles, de-duplicates and skips other schemes", () => {
    const parsed = parseOpml(SAMPLE);
    expect(parsed).toEqual({
      ok: true,
      skipped: 1,
      feeds: [
        { url: "https://example.org/feed.xml", title: "Show & Tell" },
        { url: "http://Example.COM/pod/", title: "Second" },
      ],
    });
  });
  it("refuses a file that is not OPML or has no feeds", () => {
    expect(parseOpml("<rss></rss>")).toEqual({ ok: false, reason: "notOpml" });
    expect(parseOpml("<opml><body></body></opml>")).toEqual({ ok: false, reason: "empty" });
  });
  it("matches subscriptions regardless of host case and trailing slash", () => {
    expect(feedKey("http://Example.COM/pod/")).toBe(feedKey("http://example.com/pod"));
    const split = classifyOpmlFeeds(
      [
        { url: "https://example.org/feed.xml", title: null },
        { url: "https://new.example/rss", title: null },
      ],
      ["https://EXAMPLE.org/feed.xml/"]
    );
    expect(split.present.map((f) => f.url)).toEqual(["https://example.org/feed.xml"]);
    expect(split.toAdd.map((f) => f.url)).toEqual(["https://new.example/rss"]);
  });
  it("exports escaped OPML that round-trips through the parser", () => {
    const xml = buildOpml([{ title: 'A "quoted" <show> & co', feedUrl: "https://example.org/a?x=1&y=2" }], "2026-11-10T00:00:00Z");
    expect(xml).toContain("&quot;quoted&quot;");
    const parsed = parseOpml(xml);
    expect(parsed.ok && parsed.feeds).toEqual([{ url: "https://example.org/a?x=1&y=2", title: 'A "quoted" <show> & co' }]);
  });
});
