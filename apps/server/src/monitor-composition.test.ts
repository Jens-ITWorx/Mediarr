import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MonitorEngine } from "@mediarr/monitoring";
import { PodcastMonitorProvider } from "@mediarr/podcasts";
import { ComicSeriesMonitorProvider, type ComicIssueSource } from "@mediarr/comics";
import { CreatorDiscoveryProvider, type ExtractorProvider } from "@mediarr/creator";

/**
 * ARCHITECTURE CONTRACT (M28 §2, M38, M23): Podcast, Comic-series and Creator/YouTube monitoring
 * all reuse the ONE MonitorEngine — there is no per-domain scheduler. This test registers all three
 * MonitorProviders on a SINGLE engine and proves each domain's source is discovered by the same
 * engine.tick loop, with each provider supplying only its own discovery.
 */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const feedXml = `<rss version="2.0"><channel><title>Cast</title>
  <item><title>E1</title><guid>e1</guid><enclosure url="https://cdn/e1.mp3" type="audio/mpeg"/></item>
</channel></rss>`;
const fakeHttp = () => ({ request: async () => ({ statusCode: 200, headers: {}, body: Buffer.from(feedXml), url: "u", text: () => feedXml, json: () => ({}) }) });
const fakeIssueSource: ComicIssueSource = { listIssues: async () => [{ externalId: "4000-1", issueIdentifier: "1", title: "Issue 1", storeDate: "2024-01-01" }] };
const fakeExtractor: ExtractorProvider = {
  key: "youtube",
  capabilities: async () => ({ reachable: true, version: "x", supportsFlatPlaylist: true, supportsFormatSelection: true, supportsSubtitles: true, supportsSponsorBlock: true }),
  listSource: async () => [{ providerMediaId: "vid1", title: "Video 1", url: "https://youtube.com/watch?v=vid1", publishedAt: "2024-02-01T00:00:00Z", durationSeconds: 600, contentKind: "video", liveStatus: null, channelId: "UC1", channelName: "C", thumbnailUrl: null }],
  probe: async () => { throw new Error("nu"); },
  download: async () => { throw new Error("nu"); },
};

describe("all recurring domains reuse the ONE MonitorEngine (no per-domain scheduler)", () => {
  it("podcast, comic-series and creator sources are all discovered by the same engine.tick", async () => {
    const engine = new MonitorEngine(ctx.handle.db, { onAcquire: async () => ({ acquired: false, reason: "record only" }) });
    // ONE engine, THREE domain providers — each supplies only its discovery
    engine.register(new PodcastMonitorProvider(fakeHttp() as never));
    engine.register(new ComicSeriesMonitorProvider(fakeIssueSource));
    engine.register(new CreatorDiscoveryProvider(fakeExtractor));

    const sources = {
      podcast: await engine.createSource({ kind: "podcast", provider: "podcast-feed", locator: "https://feed", label: "Cast", mode: "discover_only" }),
      comic: await engine.createSource({ kind: "comic-series", provider: "comic-series", locator: "4050-1", label: "Comic", mode: "discover_only" }),
      creator: await engine.createSource({ kind: "youtube-channel", provider: "creator-extractor", locator: "https://youtube.com/@c", label: "Creator", mode: "discover_only" }),
    };

    // the SAME loop drains all three
    for (let i = 0; i < 6; i++) {
      const r = await engine.tick();
      if (!r.sourceId) break;
    }

    // every domain discovered items via the one engine
    for (const [domain, sourceId] of Object.entries(sources)) {
      const items = await ctx.handle.db.selectFrom("discovered_items").selectAll().where("source_id", "=", sourceId).execute();
      expect(items.length, `${domain} should have discovered items via the shared engine`).toBeGreaterThan(0);
    }
  });
});
