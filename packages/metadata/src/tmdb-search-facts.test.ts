import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { dutchTitle, dutchTranslation, TmdbProvider } from "./providers/tmdb.js";

let server: Server;
let base: string;

beforeEach(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        results: [
          { id: 1, name: "Frieren", genre_ids: [16, 10765], origin_country: ["JP", "bad!"] },
          { id: 2, name: "Plain" },
        ],
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(() => server.close());

describe("TMDB Dutch translation (FS022)", () => {
  it("prefers Flemish, then Netherlands text, and skips empty entries", () => {
    expect(
      dutchTranslation([
        { iso_639_1: "en", iso_3166_1: "US", data: { overview: "English" } },
        { iso_639_1: "nl", iso_3166_1: "NL", data: { overview: "Nederlands", tagline: "NL slogan" } },
        { iso_639_1: "nl", iso_3166_1: "BE", data: { overview: "Vlaams", tagline: "" } },
      ])
    ).toEqual({ overview: "Vlaams", tagline: "NL slogan" });
    expect(dutchTranslation([{ iso_639_1: "en", data: { overview: "Only English" } }])).toEqual({
      overview: null,
      tagline: null,
    });
    expect(dutchTranslation(undefined)).toEqual({ overview: null, tagline: null });
  });
  it("FS023: keeps the Dutch title (Flemish first) only when it differs from the main title", () => {
    const translations = [
      { iso_639_1: "nl", iso_3166_1: "NL", data: { title: "De Verdwijning" } },
      { iso_639_1: "nl", iso_3166_1: "BE", data: { title: "Spoorloos" } },
    ];
    expect(dutchTitle("The Vanishing", translations)).toBe("Spoorloos");
    expect(dutchTitle("spoorloos", translations)).toBeUndefined();
    expect(dutchTitle("Show", [{ iso_639_1: "nl", data: { name: "Serie" } }])).toBe("Serie");
    expect(dutchTitle("X", undefined)).toBeUndefined();
  });
});

describe("TMDB TV search facts", () => {
  it("passes genre ids and valid origin countries through for the series type suggestion", async () => {
    const tmdb = new TmdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
      getApiKey: async () => "fixture-key",
      endpoint: base,
    });
    const hits = await tmdb.searchSeries("frieren");
    expect(hits[0]).toMatchObject({ genreIds: [16, 10765], originCountry: ["JP"] });
    expect(hits[1]).toMatchObject({ genreIds: [], originCountry: [] });
  });
});
