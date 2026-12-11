import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatOf, parsePeriodicalFeed, sniffFormat, volumeLabelFor } from "./feed.js";
import { periodicalIssuePath } from "./import.js";
import { PeriodicalMonitorProvider } from "./monitor.js";

/** Master TODO 358 — periodical feeds, editions and library paths. */
describe("periodical feeds", () => {
  it("drains future pages before caching validators and advances backfill through undated issues", async () => {
    const xml = `<rss><channel><title>Issues</title>
      <item><title>Undated</title><guid>b</guid><enclosure url="https://example.org/a.pdf" type="application/pdf"/></item>
      <item><title>New</title><guid>Z</guid><pubDate>Sat, 24 Oct 2026 08:00:00 GMT</pubDate><enclosure url="https://example.org/z.pdf" type="application/pdf"/></item>
      <item><title>Newest</title><guid>a</guid><pubDate>Sat, 24 Oct 2026 08:00:00 GMT</pubDate><enclosure url="https://example.org/new.pdf" type="application/pdf"/></item>
    </channel></rss>`;
    let etag: string | null = null;
    let moved: string | null = null;
    let permanentRedirect = false;
    const provider = new PeriodicalMonitorProvider({ request: async (_url, options) => ({
      statusCode: options?.headers?.["if-none-match"] ? 304 : 200, headers: { etag: '"v1"' },
      body: Buffer.from(xml), url: "https://cdn.invalid/feed", permanentRedirect,
      text: () => xml, json: () => ({}),
    }) }, {
      access: async () => ({ etag, lastModified: null }),
      record: async (_url, update) => { etag = update.etag; moved = update.finalUrl; },
    });
    const request = { locator: "https://example.org/feed", direction: "future" as const, limit: 1 };
    const first = await provider.discover({ ...request, cursor: { lastExternalId: null, lastPublishedAt: null } });
    expect(first.items[0]?.title).toBe("Undated");
    expect(etag).toBeNull();
    expect(moved).toBeNull();
    const second = await provider.discover({ ...request, cursor: first.cursor });
    expect(second.items[0]?.title).toBe("New");
    expect(etag).toBeNull();
    const third = await provider.discover({ ...request, cursor: second.cursor });
    expect(third.items[0]?.title).toBe("Newest");
    expect(etag).toBe('"v1"');
    permanentRedirect = true;
    expect((await provider.discover({ ...request, cursor: third.cursor })).items).toEqual([]);
    expect(moved).toBe("https://cdn.invalid/feed");
    let cursor = null;
    for (const title of ["Newest", "New", "Undated"]) {
      const page = await provider.discover({ ...request, direction: "backfill", cursor });
      expect(page.items[0]?.title).toBe(title);
      cursor = page.cursor;
      expect(etag).toBeNull();
    }
    expect(cursor?.lastPublishedAt).toBeNull();
    expect((await provider.discover({ ...request, direction: "backfill", cursor })).items).toEqual([]);
  });
  it("reads RSS issues with their enclosure format", () => {
    const feed = parsePeriodicalFeed(`<?xml version="1.0"?>
      <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
        <title>Weekly Maker</title><dc:publisher>Maker Press</dc:publisher><language>en</language>
        <item><title>Issue 12</title><guid>wm-12</guid><pubDate>Sat, 24 Oct 2026 08:00:00 GMT</pubDate>
          <enclosure url="https://example.org/wm-12.pdf" type="application/pdf" length="2048"/></item>
        <item><title>Issue 11</title><pubDate>Sat, 17 Oct 2026 08:00:00 GMT</pubDate>
          <enclosure url="https://example.org/wm-11.epub?sig=x" type="application/octet-stream"/></item>
        <item><title>Audio extra</title><enclosure url="https://example.org/a.mp3" type="audio/mpeg"/></item>
      </channel></rss>`);
    expect(feed.meta).toMatchObject({
      title: "Weekly Maker",
      publisher: "Maker Press",
      language: "en",
    });
    expect(feed.items.map((item) => [item.guid, item.format])).toEqual([
      ["wm-12", "pdf"],
      ["https://example.org/wm-11.epub?sig=x", "epub"],
      ["https://example.org/a.mp3", null],
    ]);
    expect(feed.items[0]).toMatchObject({
      publishedAt: "2026-10-24T08:00:00.000Z",
      enclosureLength: 2048,
    });
  });

  it("reads Atom entries with a rel=enclosure link", () => {
    const feed = parsePeriodicalFeed(`<feed xmlns="http://www.w3.org/2005/Atom">
      <title>Comic Monthly</title><author><name>Panel House</name></author>
      <entry><id>tag:cm,2026:7</id><title>No. 7</title><updated>2026-07-01T00:00:00Z</updated>
        <link rel="alternate" href="https://example.org/7"/>
        <link rel="enclosure" href="https://example.org/7.cbz" type="application/vnd.comicbook+zip"/></entry>
    </feed>`);
    expect(feed.meta).toMatchObject({ title: "Comic Monthly", publisher: "Panel House" });
    expect(feed.items).toEqual([
      expect.objectContaining({
        guid: "tag:cm,2026:7",
        format: "cbz",
        publishedAt: "2026-07-01T00:00:00.000Z",
      }),
    ]);
  });

  it("refuses documents that are not feeds", () => {
    expect(() => parsePeriodicalFeed("<html><body>login</body></html>")).toThrow(/RSS or Atom/);
  });

  it("sniffs the real format from the bytes, not the feed", () => {
    expect(sniffFormat(Buffer.from("%PDF-1.7\n…"))).toBe("pdf");
    const epub = Buffer.alloc(80);
    epub.writeUInt32LE(0x04034b50, 0);
    epub.writeUInt16LE(8, 26);
    epub.write("mimetype", 30, "latin1");
    epub.write("application/epub+zip", 38, "latin1");
    expect(sniffFormat(epub)).toBe("epub");
    const cbz = Buffer.from(epub);
    cbz.write("page0001", 30, "latin1");
    expect(sniffFormat(cbz)).toBe("cbz");
    expect(sniffFormat(Buffer.from("<!doctype html>"))).toBeNull();
    expect(sniffFormat(Buffer.from("PK"))).toBeNull();
    expect(formatOf(null, "https://x/y.CBZ")).toBe("cbz");
  });

  it("files issues by publication and volume with safe names", () => {
    expect(volumeLabelFor("2026-10-24T08:00:00.000Z")).toBe("2026");
    expect(volumeLabelFor(null)).toBe("Undated");
    expect(
      periodicalIssuePath({
        root: "/media/Periodicals",
        publication: "Weekly: Maker",
        volume: "2026",
        title: "Issue 12 / Special",
        publishedAt: "2026-10-24T08:00:00.000Z",
        format: "pdf",
      })
    ).toBe(
      path.join(
        "/media/Periodicals",
        "Weekly - Maker",
        "2026",
        "Weekly - Maker - 2026-10-24 - Issue 12 Special.pdf"
      )
    );
  });
});
