import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { parseExternalTitleRef } from "../external-title-ref.js";
import { CredentialMissingError } from "../governance.js";
import { originalTitleField, TmdbProvider } from "./tmdb.js";

/** FS054 — a pasted IMDb/TMDB/TVDB link or id resolves to exactly that title. */
describe("parseExternalTitleRef", () => {
  it("recognises IMDb ids and links", () => {
    expect(parseExternalTitleRef("tt0133093")).toEqual({ provider: "imdb", id: "tt0133093" });
    expect(parseExternalTitleRef(" https://www.imdb.com/title/tt0133093/?ref_=nv ")).toEqual({ provider: "imdb", id: "tt0133093" });
    expect(parseExternalTitleRef("https://m.imdb.com/title/TT0133093")).toEqual({ provider: "imdb", id: "tt0133093" });
  });
  it("recognises TMDB links and prefixed ids", () => {
    expect(parseExternalTitleRef("https://www.themoviedb.org/movie/603-the-matrix")).toEqual({ provider: "tmdb", id: "603", kind: "movie" });
    expect(parseExternalTitleRef("https://themoviedb.org/tv/1399")).toEqual({ provider: "tmdb", id: "1399", kind: "tv" });
    expect(parseExternalTitleRef("tmdb:603")).toEqual({ provider: "tmdb", id: "603", kind: null });
    expect(parseExternalTitleRef("TMDB 603")).toEqual({ provider: "tmdb", id: "603", kind: null });
  });
  it("recognises TVDB ids", () => {
    expect(parseExternalTitleRef("tvdb:81189")).toEqual({ provider: "tvdb", id: "81189" });
    expect(parseExternalTitleRef("https://thetvdb.com/?tab=series&id=81189")).toEqual({ provider: "tvdb", id: "81189" });
  });
  it("leaves ordinary titles alone", () => {
    for (const q of ["The Matrix", "2001: A Space Odyssey", "1917", "tt01", "tmdb:0", "Blade Runner 2049", "https://example.com/title/tt0133093"]) {
      expect(parseExternalTitleRef(q)).toBeNull();
    }
  });
});

let server: Server;
let endpoint: string;
let responses: Record<string, { status: number; body: unknown }>;
const requests: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture.invalid");
    const key = `${url.pathname}${url.searchParams.get("external_source") ? `?${url.searchParams.get("external_source")}` : ""}`;
    requests.push(key);
    const hit = responses[key] ?? { status: 404, body: { status_message: "not found" } };
    res.writeHead(hit.status, { "content-type": "application/json" });
    res.end(JSON.stringify(hit.body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));
beforeEach(() => {
  requests.length = 0;
  responses = {
    "/find/tt0133093?imdb_id": { status: 200, body: { movie_results: [{ id: 603, title: "The Matrix", release_date: "1999-03-31" }], tv_results: [] } },
    "/movie/603": { status: 200, body: { id: 603, title: "The Matrix", release_date: "1999-03-31" } },
    "/find/81189?tvdb_id": { status: 200, body: { movie_results: [], tv_results: [{ id: 1396, name: "Breaking Bad", first_air_date: "2008-01-20" }] } },
  };
});
function provider(key: string | null = "disposable-fixture-key") {
  return new TmdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }), {
    endpoint,
    getApiKey: async () => key,
  });
}

describe("TmdbProvider.lookupExternal", () => {
  it("resolves an IMDb id to its one movie", async () => {
    const hits = await provider().lookupExternal({ provider: "imdb", id: "tt0133093" }, "movie");
    expect(hits).toMatchObject([{ tmdbId: "603", title: "The Matrix", year: 1999 }]);
  });
  it("resolves a TMDB id directly and a TVDB id through find", async () => {
    expect(await provider().lookupExternal({ provider: "tmdb", id: "603", kind: null }, "movie")).toHaveLength(1);
    expect(await provider().lookupExternal({ provider: "tvdb", id: "81189" }, "series")).toMatchObject([{ tmdbId: "1396" }]);
  });
  it("answers no match for the other domain, an unknown id or a TMDB 404", async () => {
    expect(await provider().lookupExternal({ provider: "imdb", id: "tt0133093" }, "series")).toEqual([]);
    expect(await provider().lookupExternal({ provider: "tmdb", id: "603", kind: "movie" }, "series")).toEqual([]);
    expect(await provider().lookupExternal({ provider: "tmdb", id: "999", kind: "movie" }, "movie")).toEqual([]);
    expect(requests).not.toContain("/tv/603");
  });
  it("requires the owner's credential", async () => {
    await expect(provider(null).lookupExternal({ provider: "imdb", id: "tt0133093" }, "movie")).rejects.toBeInstanceOf(CredentialMissingError);
  });
});

/** VI034 — the original title is stored only when it differs from the title. */
describe("originalTitleField", () => {
  it("keeps a differing original title and drops a duplicate", () => {
    expect(originalTitleField("Amélie", "Le Fabuleux Destin d'Amélie Poulain")).toBe("Le Fabuleux Destin d'Amélie Poulain");
    expect(originalTitleField("Dune", "dune ")).toBeUndefined();
    expect(originalTitleField("Dune", undefined)).toBeUndefined();
    expect(originalTitleField("X", "  ")).toBeUndefined();
  });
});
