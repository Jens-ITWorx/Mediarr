import { describe, expect, it } from "vitest";
import { parsePodcastFeed } from "./feed.js";
import { PodcastMonitorProvider } from "./monitor.js";
import { fetchFeed } from "./feed-access.js";

const FEED = `<?xml version="1.0"?>
<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" version="2.0">
  <channel>
    <title>The Daily</title>
    <language>en</language>
    <link>https://example.invalid/the-daily</link>
    <itunes:author>The New York Times</itunes:author>
    <itunes:explicit>no</itunes:explicit>
    <itunes:category text="News"><itunes:category text="Daily News"/></itunes:category>
    <itunes:category text="Society &amp; Culture"/>
    <podcast:guid>917393e3-1b1e-5cef-ace4-edaa54e1f810</podcast:guid>
    <podcast:person role="host" href="https://example.invalid/mb" img="https://img/mb.jpg">Michael Barbaro</podcast:person>
    <podcast:person role="host">Sabrina Tavernise</podcast:person>
    <podcast:funding url="https://example.invalid/support">Support the show</podcast:funding>
    <podcast:liveItem status="live" start="2024-03-10T18:00:00Z" end="2024-03-10T19:00:00Z"><title>Live Q&amp;A</title><link>https://example.invalid/live</link></podcast:liveItem>
    <description>Show desc</description>
    <itunes:image href="https://img/show.jpg"/>
    <item>
      <title>Monday</title>
      <guid isPermaLink="false">ep-001</guid>
      <link>https://example.invalid/ep1</link>
      <pubDate>Mon, 03 Mar 2024 10:00:00 GMT</pubDate>
      <enclosure url="https://cdn/ep1.mp3" length="42" type="audio/mpeg"/>
      <itunes:duration>25:30</itunes:duration>
      <itunes:episode>1</itunes:episode>
      <itunes:episodeType>full</itunes:episodeType>
      <itunes:image href="https://img/ep1.jpg"/>
      <podcast:chapters url="https://cdn/ep1.chapters.json" type="application/json+chapters"/>
      <podcast:transcript url="https://cdn/ep1.srt" type="application/x-subrip"/>
      <podcast:transcript url="https://cdn/ep1.vtt" type="text/vtt"/>
      <podcast:person role="guest" group="cast">Jane Guest</podcast:person>
      <podcast:alternateEnclosure type="audio/opus" length="1200" bitrate="64000" title="Opus" default="true">
        <podcast:source uri="https://cdn/ep1.opus"/>
        <podcast:source uri="ipfs://abc"/>
      </podcast:alternateEnclosure>
    </item>
    <item>
      <title>Tuesday</title>
      <guid isPermaLink="false">ep-002</guid>
      <pubDate>Tue, 04 Mar 2024 10:00:00 GMT</pubDate>
      <enclosure url="https://cdn/ep2.mp3" length="42" type="audio/mpeg"/>
      <itunes:duration>1:01:05</itunes:duration>
    </item>
  </channel>
</rss>`;

describe("parsePodcastFeed", () => {
  it("only persists proven permanent moves and clears auth on a change of origin, including 304", async () => {
    for (const [permanentRedirect, finalUrl, statusCode] of [
      [undefined, "https://cdn.invalid/feed", 200],
      [false, "https://cdn.invalid/feed", 200],
      [true, "https://source.invalid/new", 200],
      [true, "https://cdn.invalid/feed", 200],
      [true, "https://cdn.invalid/feed", 304],
    ] as const) {
      const requester = { request: async () => ({ statusCode, headers: {}, body: Buffer.from(FEED),
        url: finalUrl, ...(permanentRedirect === undefined ? {} : { permanentRedirect }), text: () => FEED, json: () => ({}) }) };
      const fetched = await fetchFeed(requester, "https://source.invalid/feed");
      expect(fetched.redirected).toBe(true);
      expect(fetched.permanentRedirect).toBe(permanentRedirect === true);
      const updates: unknown[] = [];
      const provider = new PodcastMonitorProvider(requester, {
        access: async () => ({ conditional: null, auth: { username: "private", password: "secret" } }),
        record: async (_url, update) => { updates.push(update); },
      });
      await provider.discover({ locator: "https://source.invalid/feed", cursor: null, direction: "future", limit: 10 });
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ finalUrl: permanentRedirect ? finalUrl : null });
      expect((updates[0] as { clearAuth?: boolean }).clearAuth === true)
        .toBe(permanentRedirect === true && new URL(finalUrl).origin !== "https://source.invalid");
    }
  });

  it("never persists a permanent redirect to a login page as a subscription move", async () => {
    let recorded = false;
    const provider = new PodcastMonitorProvider({ request: async () => ({
      statusCode: 200, headers: {}, body: Buffer.from("<html>Login required</html>"),
      url: "https://login.invalid/", permanentRedirect: true,
      text: () => "<html>Login required</html>", json: () => ({}),
    }) }, {
      access: async () => ({ conditional: null, auth: null }),
      record: async () => { recorded = true; },
    });
    await expect(provider.discover({ locator: "https://source.invalid/feed", cursor: null, direction: "future", limit: 10 }))
      .rejects.toThrow("Not a podcast feed");
    expect(recorded).toBe(false);
  });
  it("parses show metadata and episodes with durable guids + enclosures", () => {
    const feed = parsePodcastFeed(FEED);
    expect(feed.show.title).toBe("The Daily");
    expect(feed.show.author).toBe("The New York Times");
    expect(feed.show.imageUrl).toBe("https://img/show.jpg");
    expect(feed.episodes).toHaveLength(2);
    expect(feed.episodes[0]).toMatchObject({ guid: "ep-001", title: "Monday", enclosureUrl: "https://cdn/ep1.mp3", enclosureType: "audio/mpeg", durationSeconds: 25 * 60 + 30, episode: 1 });
    expect(feed.episodes[1]!.durationSeconds).toBe(3600 + 65); // 1:01:05
    expect(feed.episodes[0]!.publishedAt).toBe("2024-03-03T10:00:00.000Z");
  });

  it("keeps categories, explicit, links, episode type, artwork, enclosure size and Podcasting 2.0 chapters/transcripts", () => {
    const feed = parsePodcastFeed(FEED);
    expect(feed.show).toMatchObject({ link: "https://example.invalid/the-daily", explicit: false, podcastGuid: "917393e3-1b1e-5cef-ace4-edaa54e1f810" });
    expect(feed.show.categories).toEqual(["News", "Daily News", "Society & Culture"]);
    expect(feed.episodes[0]).toMatchObject({
      enclosureLength: 42,
      episodeType: "full",
      imageUrl: "https://img/ep1.jpg",
      link: "https://example.invalid/ep1",
      chaptersUrl: "https://cdn/ep1.chapters.json",
      transcriptUrl: "https://cdn/ep1.srt",
    });
    // a feed without those tags still parses, with nulls and no categories
    expect(feed.episodes[1]).toMatchObject({ episodeType: null, chaptersUrl: null, transcriptUrl: null, imageUrl: null });
  });

  it("keeps Podcasting 2.0 persons, funding, live items and alternate enclosures", () => {
    const feed = parsePodcastFeed(FEED);
    expect(feed.show.extras.persons).toEqual([
      { name: "Michael Barbaro", role: "host", group: null, href: "https://example.invalid/mb", img: "https://img/mb.jpg" },
      { name: "Sabrina Tavernise", role: "host", group: null, href: null, img: null },
    ]);
    expect(feed.show.extras.funding).toEqual([{ url: "https://example.invalid/support", label: "Support the show" }]);
    expect(feed.show.extras.liveItems).toEqual([{ status: "live", start: "2024-03-10T18:00:00.000Z", end: "2024-03-10T19:00:00.000Z", title: "Live Q&A", link: "https://example.invalid/live" }]);
    expect(feed.episodes[0]!.extras).toEqual({
      persons: [{ name: "Jane Guest", role: "guest", group: "cast", href: null, img: null }],
      alternateEnclosures: [{ type: "audio/opus", length: 1200, bitrate: 64000, title: "Opus", sources: ["https://cdn/ep1.opus", "ipfs://abc"], default: true }],
    });
    expect(feed.episodes[1]!.extras).toEqual({ persons: [], alternateEnclosures: [] });
  });
});

describe("PodcastMonitorProvider (composes MonitorProvider — no PodcastScheduler)", () => {
  const http = (xml: string) => ({
    request: async () => ({ statusCode: 200, headers: {}, body: Buffer.from(xml), url: "u", text: () => xml, json: () => ({}) }),
  });

  it("discovers episodes and advances the cursor (future direction)", async () => {
    const provider = new PodcastMonitorProvider(http(FEED) as never);
    const first = await provider.discover({ locator: "https://feed", cursor: null, direction: "future", limit: 10 });
    expect(first.items.map((i) => i.externalId)).toEqual(["ep-001", "ep-002"]);
    expect(first.items[0]!.metadata?.enclosureUrl).toBe("https://cdn/ep1.mp3");
    expect(first.cursor.lastExternalId).toBe("ep-002");

    // next poll from the cursor yields nothing new
    const second = await provider.discover({ locator: "https://feed", cursor: first.cursor, direction: "future", limit: 10 });
    expect(second.items).toHaveLength(0);
  });

  it.each([null, { lastExternalId: null, lastPublishedAt: null }])("walks every backfill page once and preserves the checkpoint on exhaustion from %j", async (cursor) => {
    const provider = new PodcastMonitorProvider(http(FEED) as never);
    const first = await provider.discover({ locator: "https://feed", cursor, direction: "backfill", limit: 1 });
    expect(first.items.map((item) => item.externalId)).toEqual(["ep-002"]);
    expect(first.cursor).toEqual({ lastExternalId: "ep-002", lastPublishedAt: "2024-03-04T10:00:00.000Z" });
    const second = await provider.discover({ locator: "https://feed", cursor: first.cursor, direction: "backfill", limit: 1 });
    expect(second.items.map((item) => item.externalId)).toEqual(["ep-001"]);
    const exhausted = await provider.discover({ locator: "https://feed", cursor: second.cursor, direction: "backfill", limit: 1 });
    expect(exhausted.items).toEqual([]);
    expect(exhausted.cursor).toEqual(second.cursor);
  });

  it("checkpoints an undated episode without inheriting the previous page's date", async () => {
    const undated = FEED.replace("<pubDate>Mon, 03 Mar 2024 10:00:00 GMT</pubDate>", "");
    const provider = new PodcastMonitorProvider(http(undated) as never);
    const first = await provider.discover({ locator: "https://feed", cursor: null, direction: "backfill", limit: 1 });
    const second = await provider.discover({ locator: "https://feed", cursor: first.cursor, direction: "backfill", limit: 1 });
    expect(second.items.map((item) => item.externalId)).toEqual(["ep-001"]);
    expect(second.cursor).toEqual({ lastExternalId: "ep-001", lastPublishedAt: null });
    const exhausted = await provider.discover({ locator: "https://feed", cursor: second.cursor, direction: "backfill", limit: 1 });
    expect(exhausted.items).toEqual([]);
  });

  it("does not cache validators until all future pages are discovered", async () => {
    let saved = { etag: '"v1"' as string | null, lastModified: null as string | null };
    const conditionalRequests: boolean[] = [];
    const requester = {
      request: async (_url: string, options: { headers: Record<string, string> }) => {
        const conditional = options.headers["if-none-match"] === '"v1"';
        conditionalRequests.push(conditional);
        return {
          statusCode: conditional ? 304 : 200, headers: { etag: '"v1"' }, body: Buffer.from(FEED), url: "https://feed",
          text: () => FEED, json: () => ({}),
        };
      },
    };
    const provider = new PodcastMonitorProvider(requester as never, {
      access: async () => ({ conditional: saved, auth: null }),
      record: async (_locator, update) => { saved = update; },
    });
    const first = await provider.discover({ locator: "https://feed", cursor: null, direction: "future", limit: 1 });
    expect(first.items.map((item) => item.externalId)).toEqual(["ep-001"]);
    expect(saved.etag).toBeNull();
    const second = await provider.discover({ locator: "https://feed", cursor: first.cursor, direction: "future", limit: 1 });
    expect(second.items.map((item) => item.externalId)).toEqual(["ep-002"]);
    expect(saved.etag).toBe('"v1"');
    const unchanged = await provider.discover({ locator: "https://feed", cursor: second.cursor, direction: "future", limit: 1 });
    expect(unchanged.items).toEqual([]);
    expect(conditionalRequests).toEqual([false, false, true]);
    await provider.discover({ locator: "https://feed", cursor: null, direction: "backfill", limit: 1 });
    expect(saved.etag).toBeNull();
  });

  it("kinds is ['podcast'] so the shared MonitorEngine drives it", () => {
    expect(new PodcastMonitorProvider(http(FEED) as never).kinds).toEqual(["podcast"]);
  });
});
