import http from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import {
  IndexerAdmission,
  IndexerRequestError,
  Observatory,
  ReleaseDeduper,
  RssClient,
  SearchPlanner,
  TorznabClient,
  type IndexerClient,
  type IndexerQuery,
  type RawRelease,
  type SearchEvent,
} from "./index.js";

const httpClient = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });

// ---------------------------------------------------------------------------------------
// Torznab protocol client against a mock server
// ---------------------------------------------------------------------------------------

const CAPS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <searching>
    <search available="yes" supportedParams="q"/>
    <tv-search available="yes" supportedParams="q,season,ep,tvdbid"/>
    <movie-search available="yes" supportedParams="q,imdbid"/>
  </searching>
  <categories>
    <category id="2000" name="Movies">
      <subcat id="2040" name="Movies/HD"/>
    </category>
    <category id="5000" name="TV"/>
  </categories>
</caps>`;

function resultsXml(
  items: { title: string; size: number; seeders: number; peers: number; infohash?: string }[]
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
 <channel>
  ${items
    .map(
      (i) => `<item>
    <title>${i.title}</title>
    <guid>https://idx.example/details/${encodeURIComponent(i.title)}</guid>
    <link>https://idx.example/dl/${encodeURIComponent(i.title)}.torrent</link>
    <pubDate>Wed, 20 Aug 2026 10:00:00 +0000</pubDate>
    <enclosure url="https://idx.example/dl/${encodeURIComponent(i.title)}.torrent" length="${i.size}" type="application/x-bittorrent"/>
    <torznab:attr name="size" value="${i.size}"/>
    <torznab:attr name="seeders" value="${i.seeders}"/>
    <torznab:attr name="peers" value="${i.peers}"/>
    <torznab:attr name="category" value="2040"/>
    ${i.infohash ? `<torznab:attr name="infohash" value="${i.infohash}"/>` : ""}
  </item>`
    )
    .join("\n")}
 </channel>
</rss>`;
}

describe("torznab client", () => {
  let server: http.Server;
  let baseUrl: string;
  let behavior: (url: URL, res: http.ServerResponse) => void;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      behavior(new URL(req.url ?? "/", "http://x"), res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function client(): TorznabClient {
    return new TorznabClient(httpClient, {
      indexerId: "t1",
      indexerName: "MockNab",
      url: baseUrl,
      apiKey: "test-key",
      protocol: "torznab",
    });
  }

  it.each([
    ["music", "music-search", "music"],
    ["book", "book-search", "book"],
    ["audiobook", "book-search", "book"],
  ] as const)("uses a dedicated text-only %s source for titles and aliases", async (domain, tag, mode) => {
    const sent: URL[] = [];
    behavior = (url, res) => {
      if (url.searchParams.get("t") === "caps") {
        res.end(`<caps><searching><${tag} available="yes" supportedParams="q"/></searching></caps>`);
      } else {
        sent.push(url);
        res.end("<rss><channel/></rss>");
      }
    };
    const source = client();
    const caps = await source.fetchCapabilities();
    const planner = new SearchPlanner({} as never, () => source);
    const plan = planner.buildQueries({
      domain, granularity: "item", title: "Test", aliases: ["Alias"], categories: [123],
    }, caps);
    for (const step of plan) await source.search(step.query);
    expect(sent.map(({ searchParams: p }) => [p.get("t"), p.get("q"), p.get("cat")])).toEqual([
      [mode, "Test", "123"], [mode, "Alias", "123"],
    ]);
  });

  it("only sends text to a compatible mode and preserves ID-only lookups", async () => {
    behavior = (_url, res) => res.end(`<caps><searching>
      <movie-search available="yes" supportedParams="imdbid"/>
      <book-search available="yes" supportedParams="author"/>
    </searching></caps>`);
    const caps = await client().fetchCapabilities();
    const planner = new SearchPlanner({} as never, client);
    const intent = { granularity: "item", title: "Test" } as const;
    expect(planner.buildQueries({ ...intent, domain: "book" }, caps)).toEqual([]);
    expect(planner.buildQueries({ ...intent, domain: "movie", ids: { imdb: "tt0123456" } }, caps))
      .toEqual([{ strategy: "id", query: { mode: "movie", imdbid: "tt0123456" } }]);
    caps.search = { available: true, params: ["q"] };
    expect(planner.buildQueries({ ...intent, domain: "book" }, caps))
      .toEqual([{ strategy: "title", query: { mode: "search", q: "Test" } }]);
  });

  it("parses capabilities with supported params and nested categories", async () => {
    behavior = (url, res) => {
      expect(url.searchParams.get("apikey")).toBe("test-key");
      res.writeHead(200, { "content-type": "application/xml" }).end(CAPS_XML);
    };
    const caps = await client().fetchCapabilities();
    expect(caps.tvSearch).toEqual({ available: true, params: ["q", "season", "ep", "tvdbid"] });
    expect(caps.movieSearch.params).toContain("imdbid");
    expect(caps.categories).toEqual([2000, 2040, 5000]);
  });

  it("normalizes results including the peers=seeders+leechers quirk", async () => {
    behavior = (url, res) => {
      expect(url.searchParams.get("t")).toBe("movie");
      expect(url.searchParams.get("imdbid")).toBe("0133093"); // tt prefix stripped
      res.writeHead(200).end(
        resultsXml([
          {
            title: "The.Matrix.1999.1080p.BluRay-GRP",
            size: 8_000_000_000,
            seeders: 50,
            peers: 65,
            infohash: "AABBCC00112233445566778899AABBCCDDEEFF00",
          },
        ])
      );
    };
    const results = await client().search({ mode: "movie", imdbid: "tt0133093" });
    expect(results).toHaveLength(1);
    const r = results[0]!;
    expect(r.seeders).toBe(50);
    expect(r.leechers).toBe(15); // peers(65) - seeders(50)
    expect(r.sizeBytes).toBe(8_000_000_000);
    expect(r.infohash).toBe("aabbcc00112233445566778899aabbccddeeff00");
    expect(r.categories).toContain(2040);
    expect(r.downloadUrl).toContain(".torrent");
    expect(r.protocol).toBe("torrent");
  });

  it("uses Newznab configuration even when response has torrent-shaped hints", async () => {
    behavior = (_url, res) =>
      res.writeHead(200).end(
        resultsXml([
          {
            title: "The.Matrix.1999.1080p.BluRay-GRP",
            size: 8_000_000_000,
            seeders: 50,
            peers: 65,
            infohash: "AABBCC00112233445566778899AABBCCDDEEFF00",
          },
        ])
      );
    const result = await new TorznabClient(httpClient, {
      indexerId: "n1",
      indexerName: "Newznab",
      url: baseUrl,
      apiKey: null,
      protocol: "newznab",
    }).search({ mode: "search" });
    expect(result[0]).toMatchObject({ protocol: "usenet", seeders: 50 });
  });

  it("retains repeated protocol attributes and refuses contradictory scalar evidence", async () => {
    behavior = (_url, res) =>
      res.writeHead(200).end(`<?xml version="1.0"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed" xmlns:newznab="http://newznab.com/DTD/2010/feeds/attributes/">
 <channel><item><title>Repeated.Attributes</title>
  <torznab:attr name="category" value="2000"/>
  <torznab:attr name="category" value="2040"/>
  <newznab:attr name="category" value="5000"/>
  <attr name="category" value="2040"/>
  <torznab:attr name="seeders" value="10"/>
  <newznab:attr name="seeders" value="11"/>
  <torznab:attr name="peers" value="25"/>
  <newznab:attr name="peers" value="30"/>
  <torznab:attr name="tag" value="anime"/>
  <torznab:attr name="tag" value="dual-audio"/>
  <torznab:attr name="tag" value="anime"/>
  <torznab:attr name="tag" value="token=do-not-leak-tag-token"/>
  <newznab:attr name="tag" value="verified"/>
  <newznab:attr name="tag" value="password=do-not-leak-tag-password"/>
  <newznab:attr name="password" value="do-not-leak"/>
  <torznab:attr name="downloadvolumefactor" value="0"/>
  <newznab:attr name="downloadvolumefactor" value="1"/>
 </item>
 <item><title>Repeated.Consistent</title>
  <torznab:attr name="category" value="2040"/>
  <newznab:attr name="category" value="2040"/>
  <torznab:attr name="seeders" value="10"/>
  <newznab:attr name="seeders" value="10"/>
  <torznab:attr name="peers" value="25"/>
  <newznab:attr name="peers" value="25"/>
  <torznab:attr name="downloadvolumefactor" value="0"/>
 </item>
 <item><title>Repeated.Truncated</title>
  ${Array.from({ length: 65 }, () => '<torznab:attr name="downloadvolumefactor" value="0"/>').join("")}
  <torznab:attr name="size" value="${"9".repeat(129)}"/>
  <newznab:attr name="downloadvolumefactor" value="1"/>
 </item>
 <item><title>Repeated.InvalidInfohash</title>
  <torznab:attr name="infohash" value="same-secret-text"/>
  <newznab:attr name="infohash" value="same-secret-text"/>
 </item></channel>
</rss>`);

    const results = await client().search({ mode: "search" });
    expect(results).toHaveLength(4);
    const result = results[0]!;
    const consistent = results[1]!;
    const truncated = results[2]!;
    const invalidInfohash = results[3]!;
    expect(result).toMatchObject({
      categories: [2000, 2040, 5000],
      seeders: null,
      leechers: null,
      flags: [],
      attributes: {
        category: ["2000", "2040", "5000", "2040"],
        seeders: ["10", "11"],
        peers: ["25", "30"],
        downloadvolumefactor: ["0", "1"],
        tag: ["anime", "dual-audio", "anime", "verified"],
      },
    });
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(JSON.stringify(result)).not.toContain("do-not-leak-tag-token");
    expect(JSON.stringify(result)).not.toContain("do-not-leak-tag-password");
    expect(consistent).toMatchObject({
      title: "Repeated.Consistent",
      categories: [2040],
      seeders: 10,
      leechers: 15,
      flags: ["freeleech"],
      attributes: {
        category: ["2040", "2040"],
        seeders: ["10", "10"],
        peers: ["25", "25"],
        downloadvolumefactor: ["0"],
      },
    });
    expect(truncated).toMatchObject({ flags: [], categories: [], sizeBytes: null });
    expect(truncated.attributes).toBeUndefined();
    expect(invalidInfohash).toMatchObject({ infohash: null });
    expect(invalidInfohash.attributes).toBeUndefined();
    expect(JSON.stringify(invalidInfohash)).not.toContain("same-secret-text");
  });

  it("keeps malformed, impossible, and missing Torznab dates as null without losing results", async () => {
    behavior = (_url, res) =>
      res.writeHead(200).end(`<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item><title>valid</title><pubDate>Thu, 20 Aug 2026 10:00:00 +0000</pubDate></item>
  <item><title>valid-offset</title><pubDate>Thu, 20 Aug 2026 10:00:00 +02:00</pubDate></item>
  <item><title>valid-offset-free</title><pubDate>2026-08-20T10:00:00</pubDate></item>
  <item><title>missing</title></item>
  <item><title>malformed</title><pubDate>not-a-date</pubDate></item>
  <item><title>impossible-iso</title><pubDate>2026-02-30T10:00:00Z</pubDate></item>
  <item><title>impossible-iso-24-hour</title><pubDate>2026-02-28T24:00:00Z</pubDate></item>
  <item><title>impossible-time</title><pubDate>2026-08-20T25:00:00Z</pubDate></item>
  <item><title>impossible-rfc</title><pubDate>Mon, 30 Feb 2026 10:00:00 +0000</pubDate></item>
  <item><title>impossible-timezone</title><pubDate>Thu, 20 Aug 2026 10:00:00 +2460</pubDate></item>
  <item><title>date-prefix-junk</title><pubDate>2026-08-20garbage</pubDate></item>
  <item><title>impossible-month-first</title><pubDate>February 30, 2026</pubDate></item>
  <item><title>impossible-year-first-name</title><pubDate>2026 Feb 30</pubDate></item>
  <item><title>impossible-year-first-numeric</title><pubDate>2026/02/30</pubDate></item>
  <item><title>impossible-space-year-first</title><pubDate>2026 02 30</pubDate></item>
  <item><title>impossible-dashed-day-first</title><pubDate>30-Feb-2026</pubDate></item>
  <item><title>impossible-dashed-month-first</title><pubDate>02-30-2026</pubDate></item>
</channel></rss>`);

    const results = await client().search({ mode: "search" });
    expect(results.map(({ title, publishDate }) => [title, publishDate])).toEqual([
      ["valid", "2026-08-20T10:00:00.000Z"],
      ["valid-offset", "2026-08-20T08:00:00.000Z"],
      ["valid-offset-free", "2026-08-20T10:00:00.000Z"],
      ["missing", null],
      ["malformed", null],
      ["impossible-iso", null],
      ["impossible-iso-24-hour", null],
      ["impossible-time", null],
      ["impossible-rfc", null],
      ["impossible-timezone", null],
      ["date-prefix-junk", null],
      ["impossible-month-first", null],
      ["impossible-year-first-name", null],
      ["impossible-year-first-numeric", null],
      ["impossible-space-year-first", null],
      ["impossible-dashed-day-first", null],
      ["impossible-dashed-month-first", null],
    ]);
  });

  it("preserves numeric Torznab identities and never ranks impossible sizes or peer counts", async () => {
    behavior = (_url, res) => res.writeHead(200).end(`<rss><channel>
      <item><title>007</title><guid>000123</guid><size>-5</size>
        <torznab:attr name="seeders" value="-1"/><torznab:attr name="peers" value="4"/>
      </item>
      <item><title>Episode 2</title><size>9007199254740993</size>
        <torznab:attr name="seeders" value="1.5"/>
      </item>
    </channel></rss>`);
    const rows = await client().search({ mode: "search", q: "007" });
    expect(rows[0]).toMatchObject({ title: "007", guid: "000123", sizeBytes: null, seeders: null, leechers: null });
    expect(rows[1]).toMatchObject({ sizeBytes: null, seeders: null });
  });

  it("finds dotted and underscored RSS releases with a normal title query", async () => {
    behavior = (_url, res) => res.writeHead(200).end(`<rss><channel>
      <item><title>Café.Noir.S01E02.1080p</title><guid>00123</guid></item>
      <item><title>Cafe\u0301_Noir_S01E02_720p</title><guid>00124</guid></item>
      <item><title>Café.Noir.S01E03.1080p</title></item>
      <item><title>Other.Series.S01E02</title></item>
    </channel></rss>`);
    const feed = new RssClient(httpClient, { indexerId: "rss", indexerName: "Local", url: baseUrl });
    const found = await feed.search({ mode: "search", q: "Café Noir S01E02" });
    expect(found.map(row => row.guid)).toEqual(["00123", "00124"]);
    expect(found[0]?.title).toBe("Café.Noir.S01E02.1080p");
    expect(await feed.search({ mode: "search", q: "..." })).toHaveLength(0);
    expect(await feed.search({ mode: "search" })).toHaveLength(4);
  });

  it("retains numeric titles, falls back from an empty enclosure and rejects invalid RSS sizes", async () => {
    behavior = (_url, res) => res.writeHead(200).end(`<rss><channel>
      <item><title>007</title><link>https://example.invalid/a</link><enclosure url="" length="unknown"/></item>
      <item><title>Second</title><enclosure url="https://example.invalid/b" length="-2"/></item>
      <item><title>Third</title><enclosure url="https://example.invalid/c" length="1024"/></item>
    </channel></rss>`);
    const feed = new RssClient(httpClient, { indexerId: "rss", indexerName: "Local", url: baseUrl });
    const rows = await feed.search({ mode: "search" });
    expect(rows[0]).toMatchObject({ title: "007", downloadUrl: "https://example.invalid/a" });
    expect(rows.map(row => row.sizeBytes)).toEqual([null, null, 1024]);
  });

  it("keeps malformed, impossible, and missing RSS dates as null without losing results", async () => {
    behavior = (_url, res) =>
      res.writeHead(200).end(`<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item><title>valid</title><pubDate>Thu, 20 Aug 2026 10:00:00 +0000</pubDate></item>
  <item><title>valid-offset</title><pubDate>Thu, 20 Aug 2026 10:00:00 +02:00</pubDate></item>
  <item><title>valid-offset-free</title><pubDate>2026-08-20T10:00:00</pubDate></item>
  <item><title>missing</title></item>
  <item><title>malformed</title><pubDate>not-a-date</pubDate></item>
  <item><title>impossible-iso</title><pubDate>2026-02-30T10:00:00Z</pubDate></item>
  <item><title>impossible-iso-24-hour</title><pubDate>2026-02-28T24:00:00Z</pubDate></item>
  <item><title>impossible-time</title><pubDate>2026-08-20T25:00:00Z</pubDate></item>
  <item><title>impossible-rfc</title><pubDate>Mon, 30 Feb 2026 10:00:00 +0000</pubDate></item>
  <item><title>impossible-timezone</title><pubDate>Thu, 20 Aug 2026 10:00:00 +2460</pubDate></item>
  <item><title>date-prefix-junk</title><pubDate>2026-08-20garbage</pubDate></item>
  <item><title>impossible-month-first</title><pubDate>February 30, 2026</pubDate></item>
  <item><title>impossible-year-first-name</title><pubDate>2026 Feb 30</pubDate></item>
  <item><title>impossible-year-first-numeric</title><pubDate>2026/02/30</pubDate></item>
  <item><title>impossible-space-year-first</title><pubDate>2026 02 30</pubDate></item>
  <item><title>impossible-dashed-day-first</title><pubDate>30-Feb-2026</pubDate></item>
  <item><title>impossible-dashed-month-first</title><pubDate>02-30-2026</pubDate></item>
</channel></rss>`);
    const feed = new RssClient(httpClient, {
      indexerId: "rss-1",
      indexerName: "MockRSS",
      url: baseUrl,
    });

    const results = await feed.search({ mode: "search" });
    expect(results.every((result) => result.protocol === "unknown")).toBe(true);
    const declared = new RssClient(httpClient, {
      indexerId: "rss-declared",
      indexerName: "Declared RSS",
      url: baseUrl,
      releaseProtocol: "usenet",
    });
    expect(
      (await declared.search({ mode: "search" })).every((result) => result.protocol === "usenet")
    ).toBe(true);
    expect(results.map(({ title, publishDate }) => [title, publishDate])).toEqual([
      ["valid", "2026-08-20T10:00:00.000Z"],
      ["valid-offset", "2026-08-20T08:00:00.000Z"],
      ["valid-offset-free", "2026-08-20T10:00:00.000Z"],
      ["missing", null],
      ["malformed", null],
      ["impossible-iso", null],
      ["impossible-iso-24-hour", null],
      ["impossible-time", null],
      ["impossible-rfc", null],
      ["impossible-timezone", null],
      ["date-prefix-junk", null],
      ["impossible-month-first", null],
      ["impossible-year-first-name", null],
      ["impossible-year-first-numeric", null],
      ["impossible-space-year-first", null],
      ["impossible-dashed-day-first", null],
      ["impossible-dashed-month-first", null],
    ]);
  });

  it("maps HTTP 401 to an auth error and 429 to rate_limited with Retry-After", async () => {
    behavior = (_url, res) => res.writeHead(401).end("denied");
    await expect(client().search({ mode: "search", q: "x" })).rejects.toThrow(IndexerRequestError);
    await client()
      .search({ mode: "search", q: "x" })
      .catch((err: IndexerRequestError) => expect(err.detail.kind).toBe("auth"));

    behavior = (_url, res) => res.writeHead(429, { "retry-after": "120" }).end("slow down");
    await client()
      .search({ mode: "search", q: "x" })
      .catch((err: IndexerRequestError) => {
        expect(err.detail.kind).toBe("rate_limited");
        expect(err.detail.retryAfterSeconds).toBe(120);
      });
  });

  it.each([
    "<html><body>Sign in</body></html>",
    "<rss/>",
    "<rss><channel>maintenance</channel></rss>",
    "<rss><channel/><channel/></rss>",
    "<rss><channel><item><title>Incomplete</title></item>",
  ])("rejects a broken feed instead of reporting a successful empty search: %s", async (body) => {
    behavior = (_url, res) => res.writeHead(200).end(body);
    const rss = new RssClient(httpClient, { indexerId: "rss", indexerName: "Local", url: baseUrl });
    for (const source of [client(), rss]) {
      await expect(source.search({ mode: "search" })).rejects.toMatchObject({
        detail: { kind: "malformed" },
      });
    }
  });

  it("accepts a genuinely empty channel", async () => {
    behavior = (_url, res) => res.writeHead(200).end("<rss><channel/></rss>");
    const rss = new RssClient(httpClient, { indexerId: "rss", indexerName: "Local", url: baseUrl });
    for (const source of [client(), rss]) {
      await expect(source.search({ mode: "search" })).resolves.toEqual([]);
    }
  });

  it("maps newznab error documents and malformed XML", async () => {
    behavior = (_url, res) =>
      res
        .writeHead(200)
        .end(`<?xml version="1.0"?><error code="100" description="Incorrect user credentials"/>`);
    await expect(client().search({ mode: "search", q: "x" })).rejects.toMatchObject({
      detail: { kind: "auth" },
    });

    behavior = (_url, res) => res.writeHead(200).end("<<<>not xml at all");
    await expect(client().search({ mode: "search", q: "x" })).rejects.toMatchObject({
      detail: { kind: "malformed" },
    });
  });
});

// ---------------------------------------------------------------------------------------
// dedupe
// ---------------------------------------------------------------------------------------

function release(overrides: Partial<RawRelease>): RawRelease {
  return {
    indexerId: "i1",
    indexerName: "One",
    title: "Show.S01E01.1080p.WEB-GRP",
    guid: randomUUID(),
    downloadUrl: "https://x/dl",
    magnetUrl: null,
    infohash: null,
    sizeBytes: 1_000_000_000,
    publishDate: null,
    seeders: 10,
    leechers: 2,
    categories: [5040],
    flags: [],
    protocol: "torrent",
    ...overrides,
  };
}

describe("canonical dedupe", () => {
  it("keeps equal titles and sizes separate across declared and unknown transports", () => {
    const deduper = new ReleaseDeduper();
    deduper.add(release({ protocol: "torrent", seeders: null }));
    deduper.add(release({ protocol: "usenet", seeders: 50 }));
    const legacy = release({ magnetUrl: "magnet:?xt=urn:btih:abc" });
    delete legacy.protocol;
    deduper.add(JSON.parse(JSON.stringify(legacy)) as RawRelease);
    expect(deduper.groups()).toHaveLength(3);
    expect(new Set(deduper.groups().map((group) => group.key)).size).toBe(3);
  });
  it("groups by infohash across indexers, preserving every source", () => {
    const deduper = new ReleaseDeduper();
    const hash = "ab".repeat(20);
    deduper.add(release({ indexerId: "i1", infohash: hash, seeders: 10 }));
    deduper.add(release({ indexerId: "i2", infohash: hash, seeders: 50, flags: ["freeleech"] }));
    deduper.add(release({ indexerId: "i3", infohash: hash, seeders: 5 }));
    const groups = deduper.groups();
    expect(groups).toHaveLength(1);
    expect(groups[0]!.sources).toHaveLength(3);
    expect(groups[0]!.bestSeeders).toBe(50);
    expect(groups[0]!.sources.map((s) => s.indexerId).sort()).toEqual(["i1", "i2", "i3"]);
  });

  it("groups by normalized title + size tolerance without infohash", () => {
    const deduper = new ReleaseDeduper();
    deduper.add(
      release({ indexerId: "i1", title: "Show.S01E01.1080p.WEB-GRP", sizeBytes: 1_000_000_000 })
    );
    deduper.add(
      release({ indexerId: "i2", title: "show s01e01 1080p web grp", sizeBytes: 1_010_000_000 })
    ); // 1% off
    deduper.add(
      release({ indexerId: "i3", title: "Show.S01E01.1080p.WEB-GRP", sizeBytes: 2_000_000_000 })
    ); // way off
    const groups = deduper.groups();
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.sources.length === 2)).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------
// planner + observatory + admission (db-backed, fake clients)
// ---------------------------------------------------------------------------------------

class ScriptedClient implements IndexerClient {
  constructor(
    private readonly script: {
      caps?: Partial<Awaited<ReturnType<IndexerClient["fetchCapabilities"]>>>;
      onSearch: (query: IndexerQuery, signal?: AbortSignal) => Promise<RawRelease[]>;
    }
  ) {}

  async fetchCapabilities() {
    return {
      search: { available: true, params: ["q"] },
      tvSearch: { available: false, params: [] },
      movieSearch: { available: false, params: [] },
      musicSearch: { available: false, params: [] },
      bookSearch: { available: false, params: [] },
      categories: [2000],
      ...this.script.caps,
    };
  }

  search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]> {
    return this.script.onSearch(query, signal);
  }
}

describe("federated search planner", () => {
  let dbCtx: TestDbContext;
  const clients = new Map<string, IndexerClient>();

  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
    clients.clear();
  });
  afterEach(async () => {
    await dbCtx.cleanup();
  });

  function makePlanner(
    options: ConstructorParameters<typeof SearchPlanner>[2] = {}
  ): SearchPlanner {
    return new SearchPlanner(dbCtx.handle.db, (indexer) => clients.get(indexer.id)!, options);
  }

  it("lets a specifically configured slow provider finish without delaying a fast sibling", async () => {
    const slow = await insertIndexer({
      settings: JSON.stringify({ mediarrRequestTimeoutMs: "90000" }),
    });
    const fast = await insertIndexer();
    let begun!: () => void;
    const started = new Promise<void>((resolve) => {
      begun = resolve;
    });
    clients.set(
      slow.id,
      new ScriptedClient({
        onSearch: (_query, signal) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => resolve([release({ indexerId: slow.id, title: "Slow" })]),
              30_000
            );
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("deadline"));
              },
              { once: true }
            );
            begun();
          }),
      })
    );
    clients.set(
      fast.id,
      new ScriptedClient({ onSearch: async () => [release({ indexerId: fast.id, title: "Fast" })] })
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const events: SearchEvent[] = [];
      const pending = makePlanner()
        .search({ domain: "book", granularity: "item", title: "Book" }, [slow, fast], {
          onEvent: (event) => {
            events.push(event);
          },
        })
        .then((result) => {
          settled = true;
          return result;
        });
      await started;
      await vi.advanceTimersByTimeAsync(21_000);
      expect(events.some((event) => event.type === "results" && event.indexerId === fast.id)).toBe(
        true
      );
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await pending).groups).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an explicit caller deadline stricter than the configured provider budget", async () => {
    const indexer = await insertIndexer({
      settings: JSON.stringify({ mediarrRequestTimeoutMs: "90000" }),
    });
    let begun!: () => void;
    const started = new Promise<void>((resolve) => {
      begun = resolve;
    });
    clients.set(
      indexer.id,
      new ScriptedClient({
        onSearch: (_query, signal) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve([release({ indexerId: indexer.id })]), 30_000);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new Error("deadline"));
              },
              { once: true }
            );
            begun();
          }),
      })
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = makePlanner().search(
        { domain: "book", granularity: "item", title: "Book" },
        [indexer],
        {
          perIndexerDeadlineMs: 700,
        }
      );
      await started;
      await vi.advanceTimersByTimeAsync(1000);
      expect((await pending).groups).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  async function insertIndexer(overrides: Partial<IndexersTable> = {}): Promise<IndexersTable> {
    const row: IndexersTable = {
      id: randomUUID(),
      name: `idx-${Math.random().toString(36).slice(2, 7)}`,
      protocol: "torznab",
      enabled: 1,
      priority: 0,
      url: "http://placeholder.invalid/api",
      api_key: null,
      categories: "[]",
      definition_id: null,
      settings: "{}",
      request_delay_ms: null,
      rate_limit_per_hour: null,
      query_limit_per_day: null,
      grab_limit_per_day: null,
      minimum_seeders: null,
      seed_ratio: null,
      seed_time_minutes: null,
      pack_seed_time_minutes: null,
      proxy: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      ...overrides,
    };
    await dbCtx.handle.db.insertInto("indexers").values(row).execute();
    return row;
  }

  it("generates ID-first queries where supported, title elsewhere", async () => {
    const idCapable = await insertIndexer({ name: "id-capable" });
    const textOnly = await insertIndexer({ name: "text-only" });
    clients.set(
      idCapable.id,
      new ScriptedClient({
        caps: { movieSearch: { available: true, params: ["q", "imdbid"] } },
        onSearch: async () => [],
      })
    );
    clients.set(textOnly.id, new ScriptedClient({ onSearch: async () => [] }));

    const planner = makePlanner();
    const plan = await planner.plan(
      {
        domain: "movie",
        granularity: "item",
        title: "The Matrix",
        year: 1999,
        ids: { imdb: "tt0133093" },
      },
      [idCapable, textOnly]
    );

    const idPlan = plan.find((p) => p.indexerId === idCapable.id)!;
    expect(idPlan.queries[0]!.strategy).toBe("id");
    expect(idPlan.queries[0]!.query.imdbid).toBe("tt0133093");
    expect(idPlan.queries.some((q) => q.strategy === "title")).toBe(true); // generated fallback

    const textPlan = plan.find((p) => p.indexerId === textOnly.id)!;
    expect(textPlan.queries[0]!.strategy).toBe("title");
    expect(textPlan.queries[0]!.query.q).toBe("The Matrix 1999");
  });

  it.each(["season", "ep"])("retains both TV coordinates when only %s is structured", async (param) => {
    const idx = await insertIndexer();
    clients.set(idx.id, new ScriptedClient({
      caps: { tvSearch: { available: true, params: ["q", param] } },
      onSearch: async () => [],
    }));
    const plan = await makePlanner().plan(
      { domain: "series", granularity: "episode", title: "Test", season: 0, episode: 4 }, [idx]
    );
    expect(plan[0]!.queries[0]!.query).toEqual({ mode: "tvsearch", q: "Test S00E04" });
  });

  it("encodes SxxExx into text for indexers without structured season support", async () => {
    const idx = await insertIndexer();
    clients.set(idx.id, new ScriptedClient({ onSearch: async () => [] }));
    const planner = makePlanner();
    const plan = await planner.plan(
      { domain: "series", granularity: "episode", title: "The Office", season: 5, episode: 12 },
      [idx]
    );
    expect(plan[0]!.queries[0]!.query.q).toBe("The Office S05E12");
  });

  it("falls back to alias queries only when the primary yields nothing", async () => {
    const idx = await insertIndexer();
    const queriesSeen: string[] = [];
    clients.set(
      idx.id,
      new ScriptedClient({
        onSearch: async (query) => {
          queriesSeen.push(query.q ?? "");
          return query.q === "Alias Title"
            ? [release({ indexerId: idx.id, title: "Alias.Title.1080p" })]
            : [];
        },
      })
    );
    const planner = makePlanner();
    const result = await planner.search(
      { domain: "movie", granularity: "item", title: "Primary Title", aliases: ["Alias Title"] },
      [idx]
    );
    expect(queriesSeen).toEqual(["Primary Title", "Alias Title"]);
    expect(result.groups).toHaveLength(1);
  });

  it("streams fast results while a slow indexer is still running (the M06 proof)", async () => {
    const fast = await insertIndexer({ name: "fast" });
    const slow = await insertIndexer({ name: "slow" });
    clients.set(
      fast.id,
      new ScriptedClient({
        onSearch: async () => [release({ indexerId: fast.id, title: "Fast.Release.1080p" })],
      })
    );
    clients.set(
      slow.id,
      new ScriptedClient({
        onSearch: async (_q, signal) => {
          // deliberately slower than the deadline; must abort, not hang the search
          for (let i = 0; i < 100; i++) {
            if (signal?.aborted) throw new Error("aborted by deadline");
            await sleep(50);
          }
          return [];
        },
      })
    );

    const events: SearchEvent[] = [];
    const timeline: { type: string; at: number }[] = [];
    const t0 = Date.now();
    const planner = makePlanner();
    const result = await planner.search(
      { domain: "movie", granularity: "item", title: "Anything" },
      [fast, slow],
      {
        perIndexerDeadlineMs: 700,
        onEvent: (e) => {
          events.push(e);
          timeline.push({
            type: `${e.type}:${"indexerId" in e ? (e as { indexerId: string }).indexerId : ""}`,
            at: Date.now() - t0,
          });
        },
      }
    );

    // fast indexer's results streamed well before the slow indexer's deadline resolved the search
    const fastResults = timeline.find((t) => t.type === `results:${fast.id}`)!;
    expect(fastResults.at).toBeLessThan(500);
    expect(events.some((e) => e.type === "indexer-failed" && e.indexerId === slow.id)).toBe(true);
    expect(result.groups).toHaveLength(1); // useful results despite the slow indexer
    expect(result.outcome).toBe("completed");
  }, 15_000);

  it("skips budget-exhausted and temporarily-disabled indexers with recorded reasons", async () => {
    const limited = await insertIndexer({ name: "limited", rate_limit_per_hour: 1 });
    const broken = await insertIndexer({ name: "broken" });
    clients.set(limited.id, new ScriptedClient({ onSearch: async () => [] }));
    clients.set(broken.id, new ScriptedClient({ onSearch: async () => [] }));

    const observatory = new Observatory(dbCtx.handle.db);
    await observatory.recordSearch(limited.id, { ok: true, durationMs: 100 }); // consumes the 1/hour budget
    for (let i = 0; i < 4; i++) {
      await observatory.recordSearch(broken.id, {
        ok: false,
        durationMs: 50,
        error: "connection refused",
      });
    }

    const planner = makePlanner();
    const plan = await planner.plan({ domain: "movie", granularity: "item", title: "X" }, [
      limited,
      broken,
    ]);
    const limitedPlan = plan.find((p) => p.indexerId === limited.id)!;
    expect(limitedPlan.skipped!.reason).toContain("hourly rate limit");
    expect(limitedPlan.skipped!.retryAt).toBeTruthy();
    const brokenPlan = plan.find((p) => p.indexerId === broken.id)!;
    expect(brokenPlan.skipped!.reason).toContain("temporarily disabled");
  });

  it("persists the attempt ledger with plan, skips and outcome", async () => {
    const idx = await insertIndexer();
    clients.set(
      idx.id,
      new ScriptedClient({
        onSearch: async () => [release({ indexerId: idx.id })],
      })
    );
    const planner = makePlanner();
    await planner.search(
      { domain: "series", granularity: "episode", title: "Show", season: 1, episode: 1 },
      [idx],
      { trigger: "auto", resourceRef: "episode:e1", representationSlot: "uhd" }
    );
    const attempts = await dbCtx.handle.db.selectFrom("search_attempts").selectAll().execute();
    expect(attempts).toHaveLength(1);
    const attempt = attempts[0]!;
    expect(attempt.trigger).toBe("auto");
    expect(attempt.resource_ref).toBe("episode:e1");
    expect(attempt.representation_slot).toBe("uhd");
    expect(attempt.dispatched_count).toBe(1);
    expect(attempt.result_count).toBe(1);
    expect(attempt.outcome).toBe("completed");
    expect(JSON.parse(attempt.plan)[0].queries.length).toBeGreaterThan(0);
  });

  it("serves repeat intents from cache and busts it when indexer config changes", async () => {
    const idx = await insertIndexer();
    let calls = 0;
    clients.set(
      idx.id,
      new ScriptedClient({
        onSearch: async () => {
          calls++;
          return [release({ indexerId: idx.id })];
        },
      })
    );
    const planner = makePlanner();
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Cached" };

    const first = await planner.search(intent, [idx]);
    const second = await planner.search(intent, [idx]);
    expect(calls).toBe(1);
    expect(second.fromCache).toBe(true);
    expect(second.attemptId).toBe(first.attemptId);

    const reconfigured = { ...idx, updated_at: new Date(Date.now() + 1000).toISOString() };
    await planner.search(intent, [reconfigured]);
    expect(calls).toBe(2); // config version change busts the cache

    await planner.search(intent, [reconfigured], { fresh: true });
    expect(calls).toBe(3); // explicit fresh bypass
  });

  it("retains a reviewed release during another indexer's quota hold without affecting ordinary searches", async () => {
    const healthy = await insertIndexer();
    const exhausted = await insertIndexer({ query_limit_per_day: 1 });
    await new IndexerAdmission(dbCtx.handle.db).reserve("search", exhausted.id);
    const send = vi.fn(async () => [release({ indexerId: healthy.id })]);
    clients.set(healthy.id, new ScriptedClient({ onSearch: send }));
    const planner = makePlanner();
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Reviewed film" };
    const indexers = [healthy, exhausted];
    const scope = { resourceRef: "movie:one", representationSlot: "default", retainForReview: true };

    const first = await planner.search(intent, indexers, scope);
    expect(first).toMatchObject({ budgetBlocked: true, searchComplete: false, fromCache: false });
    expect(first.groups).toHaveLength(1);
    expect(planner.reviewedAttempt(intent, indexers, "movie:one", "default", first.attemptId))
      .toEqual({ groups: first.groups, attemptId: first.attemptId });
    expect(planner.reviewedAttempt(intent, indexers, "movie:other", "default", first.attemptId)).toBeNull();
    expect(planner.reviewedAttempt(intent, indexers, "movie:one", "uhd", first.attemptId)).toBeNull();
    expect(planner.reviewedAttempt(intent, [healthy], "movie:one", "default", first.attemptId)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);

    expect(await planner.search(intent, indexers, { ...scope, retainForReview: false }))
      .toMatchObject({ budgetBlocked: true, fromCache: false });
    const second = await planner.search(intent, indexers, { ...scope, fresh: true });
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(planner.reviewedAttempt(intent, indexers, "movie:one", "default", first.attemptId)).toBeNull();
  });

  it("keeps interactive result cache entries separate for each representation slot", async () => {
    const idx = await insertIndexer();
    let calls = 0;
    clients.set(
      idx.id,
      new ScriptedClient({
        onSearch: async () => {
          calls++;
          return [release({ indexerId: idx.id })];
        },
      })
    );
    const planner = makePlanner();
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Slot cache" };

    const hd = await planner.search(intent, [idx], { representationSlot: "hd" });
    const uhd = await planner.search(intent, [idx], { representationSlot: "uhd" });
    const hdAgain = await planner.search(intent, [idx], { representationSlot: "hd" });

    expect(calls).toBe(2);
    expect(hd.fromCache).toBe(false);
    expect(uhd.fromCache).toBe(false);
    expect(hdAgain.fromCache).toBe(true);
    const attempts = await dbCtx.handle.db
      .selectFrom("search_attempts")
      .select("representation_slot")
      .orderBy("started_at")
      .execute();
    expect(attempts.map((attempt) => attempt.representation_slot)).toEqual(["hd", "uhd"]);
  });

  it("bounds representation-scoped result cache entries under repeated unique requests", async () => {
    const idx = await insertIndexer();
    let calls = 0;
    clients.set(
      idx.id,
      new ScriptedClient({
        onSearch: async () => {
          calls++;
          return [release({ indexerId: idx.id })];
        },
      })
    );
    const planner = makePlanner({ maxResultCacheEntries: 2 });
    const intent = {
      domain: "movie" as const,
      granularity: "item" as const,
      title: "Bounded cache",
    };

    await planner.search(intent, [idx], { representationSlot: "slot-a" });
    await planner.search(intent, [idx], { representationSlot: "slot-b" });
    await planner.search(intent, [idx], { representationSlot: "slot-c" });
    const evicted = await planner.search(intent, [idx], { representationSlot: "slot-a" });

    expect(calls).toBe(4);
    expect(evicted.fromCache).toBe(false);
  });

  it("cancellation consumes its reserved quota without creating provider failure or cooldown", async () => {
    const idx = await insertIndexer();
    const controller = new AbortController();
    clients.set(
      idx.id,
      new ScriptedClient({
        onSearch: async () => {
          controller.abort();
          throw new IndexerRequestError({ kind: "network", message: "wrapped request aborted" });
        },
      })
    );
    const events: SearchEvent[] = [];
    const result = await makePlanner().search(
      { domain: "movie", granularity: "item", title: "Cancel" },
      [idx],
      { signal: controller.signal, onEvent: (event) => events.push(event) }
    );
    expect(result.outcome).toBe("cancelled");
    expect(events.some((event) => event.type === "indexer-failed")).toBe(false);
    const ledger = await dbCtx.handle.db
      .selectFrom("indexer_events")
      .selectAll()
      .where("indexer_id", "=", idx.id)
      .execute();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      kind: "search_reserved",
      error: "request cancelled by caller",
    });
    const obs = new Observatory(dbCtx.handle.db);
    expect((await obs.health(idx.id)).failures24h).toBe(0);
    expect(await obs.isTemporarilyDisabled(idx.id)).toMatchObject({ disabled: false });
    expect(
      await new IndexerAdmission(dbCtx.handle.db).admitSearch({ ...idx, rate_limit_per_hour: 1 })
    ).toMatchObject({ admitted: false, code: "hourly_limit" });
    await makePlanner().search(
      { domain: "movie", granularity: "item", title: "Precancelled" },
      [idx],
      { signal: controller.signal }
    );
    expect(
      await dbCtx.handle.db
        .selectFrom("indexer_events")
        .selectAll()
        .where("indexer_id", "=", idx.id)
        .execute()
    ).toHaveLength(1);
  });

  it("keeps Retry-After across planners and successful probes, then allows search after expiry", async () => {
    const idx = await insertIndexer();
    let calls = 0;
    clients.set(
      idx.id,
      new ScriptedClient({
        onSearch: async () => {
          calls++;
          if (calls === 1)
            throw new IndexerRequestError({
              kind: "rate_limited",
              message: "429 limited",
              statusCode: 429,
              retryAfterSeconds: 120,
            });
          return [release({ indexerId: idx.id })];
        },
      })
    );
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Retry" };
    await makePlanner().search(intent, [idx], { fresh: true });
    await new Observatory(dbCtx.handle.db).recordTest(idx.id, { ok: true, durationMs: 1 });
    const blocked = await makePlanner().search(intent, [idx], { fresh: true });
    expect(blocked.plan[0]?.skipped).toMatchObject({ code: "rate_limited" });
    expect(blocked.budgetBlocked).toBe(true);
    expect(calls).toBe(1);
    expect(await new IndexerAdmission(dbCtx.handle.db).reserve("search", idx.id)).toMatchObject({
      admitted: false,
      code: "rate_limited",
    });
    const obs = new Observatory(dbCtx.handle.db);
    expect((await obs.health(idx.id)).state).toBe("rate_limited");
    expect((await obs.summarize([idx.id])).get(idx.id)?.state).toBe("rate_limited");
    const row = await dbCtx.handle.db
      .selectFrom("app_settings")
      .selectAll()
      .where("key", "=", `indexer.retry-after.${idx.id}`)
      .executeTakeFirstOrThrow();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(row.value) + 1);
    try {
      expect((await makePlanner().search(intent, [idx], { fresh: true })).groups).toHaveLength(1);
      expect(calls).toBe(2);
    } finally {
      now.mockRestore();
    }
  });
});

describe("admission + observatory", () => {
  let dbCtx: TestDbContext;
  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await dbCtx.cleanup();
  });

  it("enforces request delay between searches", async () => {
    const admission = new IndexerAdmission(dbCtx.handle.db);
    const observatory = new Observatory(dbCtx.handle.db);
    const indexer = {
      id: "i1",
      request_delay_ms: 60_000,
      rate_limit_per_hour: null,
      query_limit_per_day: null,
    };

    expect((await admission.admitSearch(indexer)).admitted).toBe(true);
    await observatory.recordSearch("i1", { ok: true, durationMs: 100 });
    const denied = await admission.admitSearch(indexer);
    expect(denied.admitted).toBe(false);
    expect(denied.reason).toContain("request delay");
  });

  it("temporary disable cools off and allows a probe", async () => {
    const observatory = new Observatory(dbCtx.handle.db);
    for (let i = 0; i < 3; i++) {
      await observatory.recordSearch("i1", { ok: false, durationMs: 10, error: "boom" });
    }
    expect((await observatory.isTemporarilyDisabled("i1")).disabled).toBe(true);

    // age the failures past the 5-minute cool-off → probe allowed
    await dbCtx.handle.db
      .updateTable("indexer_events")
      .set({ occurred_at: new Date(Date.now() - 6 * 60_000).toISOString() })
      .execute();
    expect((await observatory.isTemporarilyDisabled("i1")).disabled).toBe(false);

    // a success resets the streak entirely
    await observatory.recordSearch("i1", { ok: true, durationMs: 10, resultCount: 3 });
    expect((await observatory.isTemporarilyDisabled("i1")).disabled).toBe(false);

    const health = await observatory.health("i1");
    expect(health.state).toBe("degraded"); // 3 failures vs 1 success in 24h
    expect(health.searches24h).toBe(4);
    expect(health.medianLatencyMs).toBe(10);
    expect(health.recentErrors).toContain("boom");
  });
});
