import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { readArrGrabHistory } from "./shadow.js";

let server: Server;
let baseUrl: string;
const requests: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(url.pathname + url.search);
    if (req.headers["x-api-key"] !== "secret") {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    switch (url.pathname) {
      case "/api/v3/system/status":
        return res.end(JSON.stringify({ version: "9.9.9" }));
      case "/api/v3/history":
        if (url.searchParams.get("eventType") !== "1") {
          res.statusCode = 400;
          return res.end();
        }
        if (url.searchParams.get("pageSize") === "1")
          return res.end(JSON.stringify({ records: [{ eventType: "downloadFailed" }] }));
        if (url.searchParams.get("pageSize") === "50")
          return res.end(JSON.stringify({ records: [] }));
        return res.end(
          JSON.stringify({
            records: [
              {
                id: 101,
                movieId: 7,
                sourceTitle: "Film.2026.2160p.REMUX-GROUP",
                quality: { quality: { name: "Remux-2160p" } },
                date: "2026-09-15T10:00:00Z",
                eventType: "grabbed",
                data: {
                  indexer: "Tracker A",
                  releaseGroup: "GROUP",
                  downloadUrl: "https://secret.invalid/torrent?id=123",
                },
              },
              {
                id: 102,
                episodeId: 33,
                sourceTitle: "Series.S02E04.1080p-GROUP",
                quality: { quality: { name: "WEBDL-1080p" } },
                date: "2026-09-15T09:00:00Z",
                eventType: "grabbed",
                data: { indexerName: "Tracker B", releaseGroup: "GROUP" },
              },
            ],
          })
        );
      case "/api/v3/movie":
        return res.end(JSON.stringify([{ id: 7, tmdbId: 603, title: "Film" }]));
      case "/api/v3/series":
        return res.end(JSON.stringify([{ id: 8, tvdbId: 73244, title: "Series" }]));
      case "/api/v3/episode/33":
        return res.end(JSON.stringify({ id: 33, seriesId: 8, seasonNumber: 2, episodeNumber: 4 }));
      default:
        res.statusCode = 404;
        return res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], timeoutMs: 5_000 });

describe("Shadow donor grab history", () => {
  it("projects only bounded Radarr decision evidence and never leaks donor URLs or API keys", async () => {
    requests.length = 0;
    const events = await readArrGrabHistory(
      http,
      { app: "radarr", url: baseUrl, apiKey: "secret" },
      2
    );
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      id: "101",
      app: "radarr",
      provider: "tmdb",
      externalId: "603",
      itemTitle: "Film",
      sourceTitle: "Film.2026.2160p.REMUX-GROUP",
      indexer: "Tracker A",
      releaseGroup: "GROUP",
      quality: "Remux-2160p",
    });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("downloadUrl");
    expect(serialized).not.toContain("secret.invalid");
    expect(requests).toContain("/api/v3/history?page=1&pageSize=2&sortKey=date&sortDirection=descending&eventType=1");
  });

  it("resolves Sonarr history to TVDB plus season/episode without fuzzy title identity", async () => {
    const events = await readArrGrabHistory(
      http,
      { app: "sonarr", url: baseUrl, apiKey: "secret" },
      2
    );
    expect(events[1]).toMatchObject({
      id: "102",
      app: "sonarr",
      provider: "tvdb",
      externalId: "73244",
      itemTitle: "Series",
      season: 2,
      episode: 4,
      sourceTitle: "Series.S02E04.1080p-GROUP",
      quality: "WEBDL-1080p",
    });
  });

  it.each(["radarr", "sonarr"] as const)("rejects an ignored grab filter on %s", async (app) => {
    await expect(readArrGrabHistory(http, { app, url: baseUrl, apiKey: "secret" }, 1))
      .rejects.toThrow("grab history");
  });

  it("clamps the requested history window and accepts an empty page", async () => {
    requests.length = 0;
    expect(await readArrGrabHistory(http, { app: "radarr", url: baseUrl, apiKey: "secret" }, 70)).toEqual([]);
    expect(requests).toContain("/api/v3/history?page=1&pageSize=50&sortKey=date&sortDirection=descending&eventType=1");
    expect(requests).not.toContain("/api/v3/movie");
  });

  it("rejects unsupported donor apps", async () => {
    await expect(
      readArrGrabHistory(http, { app: "lidarr", url: baseUrl, apiKey: "secret" }, 1)
    ).rejects.toThrow("supports radarr and sonarr");
  });
});
