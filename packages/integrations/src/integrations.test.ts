import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { matchesEventPattern } from "./notify.js";
import { SeerrClient } from "./seerr.js";
import { TdarrClient } from "./tdarr.js";
import { MediaServerClient } from "./mediaservers.js";

describe("matchesEventPattern", () => {
  it("supports exact, prefix-wildcard and match-all patterns", () => {
    expect(matchesEventPattern(["grab.failed"], "grab.failed")).toBe(true);
    expect(matchesEventPattern(["grab.*"], "grab.failed")).toBe(true);
    expect(matchesEventPattern(["grab.*"], "grab.sent")).toBe(true);
    expect(matchesEventPattern(["grab.*"], "import.completed")).toBe(false);
    expect(matchesEventPattern(["*"], "anything.at.all")).toBe(true);
    expect(matchesEventPattern([], "grab.failed")).toBe(false);
    // "grab.*" must not match a type that merely starts with "grab" sans dot
    expect(matchesEventPattern(["grab.*"], "grabby")).toBe(false);
  });
});

/** Mock external servers prove the adapters speak the documented contracts. */
describe("integration clients against mock servers", () => {
  let server: Server;
  let base: string;
  const requests: {
    method: string;
    url: string;
    headers: IncomingMessage["headers"];
    body: string;
  }[] = [];

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
        const respond = (obj: unknown): void => {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(obj));
        };
        const url = req.url ?? "";
        if (url === "/api/v1/status") return respond({ version: "2.7.3" });
        if (url.startsWith("/api/v1/user")) {
          if (req.headers["x-api-key"] !== "good-key") {
            res.writeHead(401, { "content-type": "application/json" }).end("{}");
            return;
          }
          return respond({ results: [] });
        }
        if (url === "/api/v2/status") return respond({ status: "good" });
        if (url === "/api/v2/cruddb") return respond({ tdarrVersion: "2.45.01" });
        if (url === "/api/v2/get-nodes")
          return respond({ node1: { nodeName: "main", workers: { w1: {}, w2: {} } } });
        if (url === "/api/v2/scan-files") return respond({});
        if (url === "/System/Info") return respond({ Version: "10.10.3", ServerName: "jelly" });
        if (url === "/Library/VirtualFolders")
          return respond([
            {
              Name: "Movies",
              CollectionType: "movies",
              Locations: ["/data/movies"],
              ItemId: "abc",
            },
          ]);
        if (url === "/Library/Media/Updated") return respond({});
        if (url.startsWith("/Items?userId=user-1&IncludeItemTypes=Movie"))
          return respond({
            TotalRecordCount: 1,
            Items: [
              {
                Id: "j1",
                Name: "Alpha",
                Path: "/data/movies/a.mkv",
                ProviderIds: {},
                UserData: { Played: true, LastPlayedDate: "2026-10-01T20:00:00.0000000Z" },
              },
            ],
          });
        if (url.startsWith("/Items?IncludeItemTypes=Movie")) {
          const start = Number(new URL(url, "http://x").searchParams.get("StartIndex"));
          return respond({
            TotalRecordCount: 2,
            Items: [
              start === 0
                ? {
                    Id: "j1",
                    Name: "Alpha",
                    ProductionYear: 2020,
                    Path: "/data/movies/a.mkv",
                    ProviderIds: { Tmdb: "100", Imdb: "tt0000100" },
                  }
                : { Id: "j2", Name: "Beta", Path: "/data/movies/b.mkv", ProviderIds: {} },
            ],
          });
        }
        if (url.startsWith("/library/sections/hd/all?type=1"))
          return respond({
            MediaContainer: {
              totalSize: 1,
              Metadata: [
                {
                  ratingKey: "p1",
                  title: "Gamma",
                  year: 2021,
                  viewCount: 2,
                  lastViewedAt: 1790000000,
                  Guid: [{ id: "imdb://tt0000300" }, { id: "tmdb://300" }],
                  Media: [
                    { Part: [{ file: "/data/movies/g.mkv" }, { file: "/data/movies/g2.mkv" }] },
                  ],
                },
              ],
            },
          });
        if (url.startsWith("/library/sections/uhd/all?type=1"))
          return respond({ MediaContainer: { totalSize: 0, Metadata: [] } });
        if (url === "/identity") return respond({ MediaContainer: { version: "1.42.0" } });
        if (url === "/library/sections" && req.headers["x-plex-token"] === "wrong-plex-token") {
          res.writeHead(401, { "content-type": "application/json" }).end("{}");
          return;
        }
        if (url === "/library/sections")
          return respond({
            MediaContainer: {
              Directory: [
                {
                  key: "hd",
                  title: "HD movies",
                  type: "movie",
                  Location: [{ path: "/data/movies" }],
                },
                {
                  key: "uhd",
                  title: "UHD movies",
                  type: "movie",
                  Location: [{ path: "/data/uhd" }],
                },
              ],
            },
          });
        respond({});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(() => server.close());

  const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });

  it("SeerrClient reports version + auth state separately", async () => {
    const good = await new SeerrClient(http, { url: base, apiKey: "good-key" }).test();
    expect(good).toMatchObject({ ok: true, version: "2.7.3" });

    const bad = await new SeerrClient(http, { url: base, apiKey: "bad-key" }).test();
    expect(bad.ok).toBe(false);
    expect(bad.version).toBe("2.7.3"); // reachable — key is the broken half
    expect(bad.detail).toContain("API key rejected");
  });

  it("TdarrClient tests, reads version, lists nodes and requests scans", async () => {
    const client = new TdarrClient(http, { url: base, libraryId: "lib1" });
    const health = await client.test();
    expect(health.ok).toBe(true);
    expect(health.version).toBe("2.45.01");

    const nodes = await client.nodes();
    expect(nodes).toEqual([{ id: "node1", name: "main", workers: 2 }]);

    await client.requestScan(["/data/movies/x.mkv"]);
    const scan = requests.find((r) => r.url === "/api/v2/scan-files");
    expect(scan).toBeTruthy();
    expect(JSON.parse(scan!.body)).toEqual({
      data: {
        scanConfig: {
          dbID: "lib1",
          arrayOrPath: ["/data/movies/x.mkv"],
          mode: "scanFolderWatcher",
        },
      },
    });
  });

  it("Jellyfin client uses modern MediaBrowser Authorization and refreshes exact paths", async () => {
    const client = new MediaServerClient(http, "jellyfin", { url: base, token: "jf-token" });
    const health = await client.test();
    expect(health).toMatchObject({ ok: true, version: "10.10.3", detail: "jelly" });

    const libraries = await client.libraries();
    expect(libraries).toEqual([
      { id: "abc", name: "Movies", kind: "movies", paths: ["/data/movies"] },
    ]);

    await client.refreshPath("/data/movies/new.mkv");
    const refresh = requests.find((r) => r.url === "/Library/Media/Updated");
    expect(refresh).toBeTruthy();
    expect(refresh!.headers.authorization).toBe('MediaBrowser Token="jf-token"');
    expect(refresh!.headers["x-emby-token"]).toBeUndefined();
    expect(JSON.parse(refresh!.body)).toEqual({
      Updates: [{ Path: "/data/movies/new.mkv", UpdateType: "Created" }],
    });
  });

  it("preserves the separate Plex and Emby wire authentication contracts", async () => {
    const start = requests.length;
    await new MediaServerClient(http, "plex", { url: base, token: "plex-token" }).test();
    await new MediaServerClient(http, "emby", { url: base, token: "emby-token" }).test();
    const plex = requests.slice(start).find((request) => request.url === "/library/sections");
    const emby = requests.slice(start).find((request) => request.url === "/System/Info");
    expect(plex!.headers["x-plex-token"]).toBe("plex-token");
    expect(plex!.headers.authorization).toBeUndefined();
    expect(emby!.headers["x-emby-token"]).toBe("emby-token");
    expect(emby!.headers.authorization).toBeUndefined();
  });

  it("Plex rejects a wrong token even though its public identity endpoint succeeds", async () => {
    const client = new MediaServerClient(http, "plex", { url: base, token: "wrong-plex-token" });
    expect(await client.test()).toMatchObject({
      ok: false,
      detail: "reachable but token rejected",
    });
    const good = new MediaServerClient(http, "plex", { url: base, token: "plex-token" });
    expect(await good.test()).toMatchObject({ ok: true, version: "1.42.0" });
  });

  it("encodes Jellyfin quoted token values without adding authorization parameters", async () => {
    const start = requests.length;
    await new MediaServerClient(http, "jellyfin", {
      url: base,
      token: 'key", DeviceId="injected\\%',
    }).test();
    expect(requests[start]!.headers.authorization).toBe(
      'MediaBrowser Token="key%22%2C%20DeviceId%3D%22injected%5C%25"'
    );
    expect(requests[start]!.headers["x-emby-token"]).toBeUndefined();
  });

  it("rejects invalid Jellyfin token characters before dispatch without exposing the token", async () => {
    const start = requests.length;
    const health = await new MediaServerClient(http, "jellyfin", {
      url: base,
      token: "private-token\r\nInjected: value",
    }).test();
    expect(health).toMatchObject({
      ok: false,
      detail: "Jellyfin API token contains invalid characters",
    });
    expect(requests).toHaveLength(start);
    expect(JSON.stringify(health)).not.toContain("private-token");
  });

  it("lists movie items with paths and provider ids page by page (TODO 339)", async () => {
    const jellyfin = new MediaServerClient(http, "jellyfin", { url: base, token: "jf-token" });
    const first = await jellyfin.movieItemsPage(null, 1);
    expect(first).toEqual({
      items: [
        {
          id: "j1",
          title: "Alpha",
          year: 2020,
          paths: ["/data/movies/a.mkv"],
          tmdb: "100",
          imdb: "tt0000100",
          played: null,
          lastPlayedAt: null,
        },
      ],
      next: "1",
    });
    const second = await jellyfin.movieItemsPage(first.next, 1);
    expect(second).toMatchObject({ items: [{ id: "j2", tmdb: null, imdb: null }], next: null });
    // watched state needs a user-scoped listing (TODO 334)
    const user = new MediaServerClient(http, "jellyfin", {
      url: base,
      token: "jf-token",
      userId: "user-1",
    });
    // the drift listing stays unscoped even with a user configured
    expect((await user.movieItemsPage(null, 1)).items[0]).toMatchObject({ id: "j1", played: null });
    expect((await user.itemsPage("movie", null, 200, true)).items[0]).toMatchObject({
      played: true,
      lastPlayedAt: "2026-10-01T20:00:00.000Z",
    });

    const plex = new MediaServerClient(http, "plex", { url: base, token: "plex-token" });
    const hd = await plex.movieItemsPage(null);
    expect(hd).toEqual({
      items: [
        {
          id: "p1",
          title: "Gamma",
          year: 2021,
          paths: ["/data/movies/g.mkv", "/data/movies/g2.mkv"],
          tmdb: "300",
          imdb: "tt0000300",
          played: true,
          lastPlayedAt: new Date(1790000000 * 1000).toISOString(),
        },
      ],
      next: "1:0",
    });
    expect(await plex.movieItemsPage(hd.next)).toEqual({ items: [], next: null });
  });

  it("Plex targeted refresh stays within one matching library and never falls back to all sections", async () => {
    const client = new MediaServerClient(http, "plex", { url: base, token: "plex-token" });
    const start = requests.length;
    for (const target of [
      "/unmapped/movie.mkv",
      "/data/movies-uhd/movie.mkv",
      "/data/movies/../other/movie.mkv",
    ]) {
      await expect(client.refreshPath(target)).rejects.toThrow("exactly one matching library path");
    }
    expect(requests.slice(start).every((request) => request.url === "/library/sections")).toBe(
      true
    );
    await client.refreshPath("/data/movies/allowed.mkv");
    const refreshes = requests.slice(start).filter((request) => request.url.includes("/refresh"));
    expect(refreshes.map((request) => request.url)).toEqual([
      "/library/sections/hd/refresh?path=%2Fdata%2Fmovies%2Fallowed.mkv",
    ]);
    expect(refreshes[0]!.headers["x-plex-token"]).toBe("plex-token");
    await client.publishFilePath("/data/movies/Film/Film.mkv");
    expect(requests.at(-1)!.url).toBe("/library/sections/hd/refresh?path=%2Fdata%2Fmovies%2FFilm");
    await client.refreshAll();
    expect(requests.at(-1)!.url).toBe("/library/sections/all/refresh");
  });
});
