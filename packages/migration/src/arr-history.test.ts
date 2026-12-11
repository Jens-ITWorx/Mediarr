import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { parseArrHistoryRecord, readArrHistory } from "./arr-history.js";

const radarrRecord = (id: number) => ({
  id,
  date: "2026-01-02T03:04:05Z",
  eventType: "grabbed",
  sourceTitle: `Example.Movie.2024.1080p-${id}`,
  quality: { quality: { name: "Bluray-1080p" } },
  data: { indexer: "Example Indexer" },
  movie: { tmdbId: 603 },
});

describe("ST122 arr history", () => {
  it("parses Radarr and Sonarr records with their external ids", () => {
    expect(parseArrHistoryRecord("radarr", radarrRecord(7))).toEqual({
      sourceId: "radarr:7",
      eventType: "grabbed",
      sourceTitle: "Example.Movie.2024.1080p-7",
      occurredAt: "2026-01-02T03:04:05.000Z",
      quality: "Bluray-1080p",
      indexer: "Example Indexer",
      tmdbId: 603,
      tvdbId: null,
      seasonNumber: null,
      episodeNumber: null,
    });
    expect(
      parseArrHistoryRecord("sonarr", {
        id: 9,
        date: "2026-01-02T03:04:05Z",
        eventType: "downloadFolderImported",
        sourceTitle: "Show.S01E02",
        series: { tvdbId: 81189 },
        episode: { seasonNumber: 1, episodeNumber: 2 },
      })
    ).toMatchObject({ sourceId: "sonarr:9", tvdbId: 81189, seasonNumber: 1, episodeNumber: 2, tmdbId: null });
    expect(parseArrHistoryRecord("radarr", { id: 1, date: "not a date", eventType: "grabbed", sourceTitle: "x" })).toBeNull();
    expect(parseArrHistoryRecord("radarr", null)).toBeNull();
  });

  it("pages newest first until a short page, and keeps what it read when a page fails", async () => {
    const pages = [Array.from({ length: 250 }, (_, i) => radarrRecord(i + 1)), [radarrRecord(999)]];
    const urls: string[] = [];
    const http: HttpRequester = {
      async request(url) {
        urls.push(String(url));
        const body = pages.shift();
        if (!body) throw new Error("gone");
        return { statusCode: 200, headers: {}, body: Buffer.alloc(0), url: String(url), text: () => "", json: () => ({ records: body }) };
      },
    };
    const result = await readArrHistory(http, { app: "radarr", url: "http://radarr.local:7878/", apiKey: "k" });
    expect(result).toMatchObject({ complete: true });
    expect(result.records).toHaveLength(251);
    expect(urls[0]).toContain("/api/v3/history?page=1&pageSize=250&sortKey=date&sortDirection=descending&includeMovie=true");

    const failing: HttpRequester = {
      async request() {
        throw new Error("down");
      },
    };
    expect(await readArrHistory(failing, { app: "sonarr", url: "http://sonarr.local", apiKey: "k" })).toEqual({ records: [], complete: false });
  });
});
