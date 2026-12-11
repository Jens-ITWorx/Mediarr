import { describe, expect, it } from "vitest";
import type { ListSourcesTable } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import { TraktListAdapter, traktApiPath } from "./list-adapters.js";

/** Master TODO 270 — Trakt public lists and watchlists with the owner's client id. */
const http = (body: unknown, status = 200) => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const requester: HttpRequester = {
    request: async (url, options) => {
      calls.push({ url: String(url), headers: options?.headers ?? {} });
      const text = JSON.stringify(body);
      return {
        statusCode: status,
        headers: {},
        body: Buffer.from(text),
        url: String(url),
        text: () => text,
        json: () => body,
      };
    },
  };
  return { requester, calls };
};
const source = (url: string, domain = "movie") =>
  ({ name: "List", url, domain }) as ListSourcesTable;

describe("Trakt list adapter", () => {
  it("maps list and watchlist URLs to API paths and refuses other hosts", () => {
    expect(traktApiPath("https://trakt.tv/users/jens/lists/sci-fi", "movie")).toBe(
      "/users/jens/lists/sci-fi/items/movies"
    );
    expect(traktApiPath("https://trakt.tv/users/jens/watchlist", "series")).toBe(
      "/users/jens/watchlist/shows"
    );
    expect(() => traktApiPath("https://evil.example/users/jens/watchlist", "movie")).toThrow(
      /trakt.tv/
    );
    expect(() => traktApiPath("https://trakt.tv/users/../watchlist", "movie")).toThrow();
  });

  it("reads items keyed by IMDb/TMDB ids with the client id header", async () => {
    const { requester, calls } = http([
      {
        type: "movie",
        movie: { title: "Dune", year: 2021, ids: { trakt: 1, imdb: "tt1160419", tmdb: 438631 } },
      },
      { type: "movie", movie: { title: "Old", year: 1950, ids: { trakt: 2, tmdb: 99 } } },
      { type: "movie", movie: { title: "", ids: {} } },
    ]);
    const adapter = new TraktListAdapter(requester, async () => "client-123");
    expect(await adapter.fetchItems(source("https://trakt.tv/users/jens/lists/sci-fi"))).toEqual([
      { externalKey: "imdb:tt1160419", title: "Dune", year: 2021 },
      { externalKey: "tmdb:99", title: "Old", year: 1950 },
    ]);
    expect(calls[0]!.url).toBe("https://api.trakt.tv/users/jens/lists/sci-fi/items/movies");
    expect(calls[0]!.headers["trakt-api-key"]).toBe("client-123");
    expect(calls[0]!.headers["trakt-api-version"]).toBe("2");
  });

  it("refuses without a client id and explains a private list", async () => {
    await expect(
      new TraktListAdapter(http([]).requester, async () => null).fetchItems(
        source("https://trakt.tv/users/jens/watchlist")
      )
    ).rejects.toThrow(/TRAKT_CLIENT_ID/);
    await expect(
      new TraktListAdapter(http({}, 404).requester, async () => "k").fetchItems(
        source("https://trakt.tv/users/jens/watchlist")
      )
    ).rejects.toThrow(/not public/);
  });
});
