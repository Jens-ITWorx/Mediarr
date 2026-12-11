import { describe, expect, it } from "vitest";
import { passesFilter } from "@mediarr/monitoring";
import { CreatorDiscoveryProvider } from "./monitor.js";
import { YtDlpExtractor } from "./ytdlp.js";
import type { DiscoveredMedia, ExtractorProvider } from "./extractor.js";

const item = (id: string): DiscoveredMedia => ({
  providerMediaId: id,
  title: id,
  url: `https://youtube.com/watch?v=${id}`,
  publishedAt: null,
  durationSeconds: 60,
  contentKind: "video",
  liveStatus: null,
  channelId: "UC1",
  channelName: "Channel",
  thumbnailUrl: null,
});
describe("creator discovery cursors", () => {
  it("hydrates dates only when filters need them, without fabricating metadata after a probe failure", async () => {
    let probes = 0;
    const provider = new CreatorDiscoveryProvider({
      listSource: async () => [item("dated"), item("unavailable")],
      probe: async (url: string) => {
        probes++;
        if (url.includes("unavailable")) throw new Error("private");
        return { publishedAt: "2026-01-02T00:00:00Z", durationSeconds: 60 };
      },
    } as unknown as ExtractorProvider);
    await provider.discover({
      locator: "channel",
      cursor: null,
      direction: "backfill",
      limit: 100,
    });
    expect(probes).toBe(0);
    const result = await provider.discover({
      locator: "channel",
      cursor: null,
      direction: "backfill",
      limit: 100,
      requiredMetadata: ["publishedAt"],
    });
    expect(probes).toBe(2);
    expect(result.items[0]?.publishedAt).toBe("2026-01-02T00:00:00Z");
    // A failed probe defers the item (and the cursor) to the next pass instead of judging it unknown.
    expect(result.items).toHaveLength(1);
  });
  it("hydrates format details for format-level filters and lets the filter judge them", async () => {
    const provider = new CreatorDiscoveryProvider({
      listSource: async () => [item("uhd"), item("sd"), item("private")],
      probe: async (url: string) => {
        if (url.includes("private")) throw new Error("private");
        const uhd = url.includes("uhd");
        return {
          publishedAt: null,
          durationSeconds: 60,
          tags: uhd ? ["Homelab", "Unraid"] : ["vlog"],
          language: "en",
          formats: [
            {
              formatId: "a",
              ext: "m4a",
              vcodec: "none",
              acodec: "mp4a",
              height: null,
              fps: null,
              hdr: null,
              filesizeBytes: null,
              audioOnly: true,
            },
            {
              formatId: "v",
              ext: "webm",
              vcodec: uhd ? "av01.0.12M.10" : "avc1.4d401f",
              acodec: "none",
              height: uhd ? 2160 : 480,
              fps: 30,
              hdr: uhd ? "HDR10" : "SDR",
              filesizeBytes: null,
              audioOnly: false,
            },
          ],
        };
      },
    } as unknown as ExtractorProvider);
    const result = await provider.discover({
      locator: "channel",
      cursor: null,
      direction: "backfill",
      limit: 100,
      requiredMetadata: ["formatDetails"],
    });
    const filter = {
      minHeight: 1080,
      requireHdr: true,
      videoCodecs: ["av01"],
      tagsInclude: ["homelab"],
      language: "en",
    };
    const verdicts = result.items.map((entry) => passesFilter(entry, filter));
    expect(verdicts[0]).toEqual({ ok: true });
    expect(verdicts[1]?.ok).toBe(false);
    // The private item's probe failed: it is deferred, never filtered out for good.
    expect(result.items).toHaveLength(2);
    expect(
      passesFilter({ externalId: "x", title: "x", publishedAt: null, metadata: {} }, filter)
    ).toEqual({
      ok: false,
      reason: "tags unavailable for filter",
    });
  });

  it("walks more than one historical page and terminates without repeating it", async () => {
    const media = Array.from({ length: 205 }, (_, i) => item(String(i)));
    const provider = new CreatorDiscoveryProvider({
      listSource: async (_url: string, opts?: { offset?: number; limit?: number }) =>
        media.slice(opts?.offset ?? 0, (opts?.offset ?? 0) + (opts?.limit ?? 100)),
    } as unknown as ExtractorProvider);
    const first = await provider.discover({
      locator: "channel",
      cursor: null,
      direction: "backfill",
      limit: 100,
    });
    const second = await provider.discover({
      locator: "channel",
      cursor: first.cursor,
      direction: "backfill",
      limit: 100,
    });
    const third = await provider.discover({
      locator: "channel",
      cursor: second.cursor,
      direction: "backfill",
      limit: 100,
    });
    const end = await provider.discover({
      locator: "channel",
      cursor: third.cursor,
      direction: "backfill",
      limit: 100,
    });
    expect([first.items.length, second.items.length, third.items.length, end.items.length]).toEqual(
      [100, 100, 5, 0]
    );
    expect(
      new Set([...first.items, ...second.items, ...third.items].map((x) => x.externalId)).size
    ).toBe(205);
  });
  it("baselines undated flat listings, then discovers new provider IDs without acquiring old history", async () => {
    const media = [item("old")];
    const provider = new CreatorDiscoveryProvider({
      listSource: async () => media,
    } as unknown as ExtractorProvider);
    const first = await provider.discover({
      locator: "channel",
      cursor: { lastPublishedAt: "2026-01-01" },
      direction: "future",
      limit: 100,
    });
    expect(first.items).toHaveLength(0);
    media.unshift(item("new"));
    const second = await provider.discover({
      locator: "channel",
      cursor: first.cursor,
      direction: "future",
      limit: 100,
    });
    expect(second.items.map((x) => x.externalId)).toEqual(["new"]);
  });
  it("maps zero-based history offsets to bounded yt-dlp playlist arguments", async () => {
    let args: string[] = [];
    const extractor = new YtDlpExtractor(async (actual) => {
      args = actual;
      return { stdout: '{"entries":[]}', stderr: "", code: 0 };
    });
    await extractor.listSource("https://youtube.com/channel/UC1", { offset: 100, limit: 100 });
    expect(
      args.slice(args.indexOf("--playlist-start"), args.indexOf("--playlist-start") + 2)
    ).toEqual(["--playlist-start", "101"]);
    expect(args.slice(args.indexOf("--playlist-end"), args.indexOf("--playlist-end") + 2)).toEqual([
      "--playlist-end",
      "200",
    ]);
  });
});
