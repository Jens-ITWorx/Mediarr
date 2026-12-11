import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { CredentialMissingError, MetadataNoMatchError } from "../governance.js";
import { TmdbProvider } from "./tmdb.js";

let server: Server;
let endpoint: string;
let find: unknown;
let detail: Record<string, unknown>;
const requests: { path: string; externalSource: string | null }[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture.invalid");
    requests.push({ path: url.pathname, externalSource: url.searchParams.get("external_source") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(url.pathname.startsWith("/find/") ? find : detail));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));
beforeEach(() => {
  requests.length = 0;
  find = { tv_results: [{ id: 95396 }] };
  detail = {
    id: 95396,
    name: "Catalog fixture",
    first_air_date: "2022-01-01",
    external_ids: { tvdb_id: 371980 },
    seasons: [
      { season_number: 0, episode_count: 1 },
      { season_number: 1, episode_count: 9 },
      { season_number: 2, episode_count: 10 },
    ],
  };
});
function provider(key: string | null = "disposable-fixture-key") {
  return new TmdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }), {
    endpoint,
    getApiKey: async () => key,
  });
}
describe("exact TVDB to TMDB Series catalog lookup", () => {
  it("resolves the external alias and retains the real catalog, including specials", async () => {
    const result = await provider().seriesStructureByTvdb("371980");
    expect(result).toMatchObject({ tmdbId: "95396", title: "Catalog fixture", year: 2022 });
    expect(result.seasons.map((s) => [s.seasonNumber, s.episodeCount])).toEqual([
      [0, 1],
      [1, 9],
      [2, 10],
    ]);
    expect(requests).toEqual([
      { path: "/find/371980", externalSource: "tvdb_id" },
      { path: "/tv/95396", externalSource: null },
    ]);
  });
  it("requires the owner's configured credential without making a request", async () => {
    await expect(provider(null).seriesStructureByTvdb("371980")).rejects.toBeInstanceOf(
      CredentialMissingError
    );
    expect(requests).toEqual([]);
  });
  it("distinguishes no catalog match from malformed or ambiguous evidence", async () => {
    find = { tv_results: [] };
    await expect(provider().seriesStructureByTvdb("371980")).rejects.toBeInstanceOf(
      MetadataNoMatchError
    );
    find = { tv_results: [{ id: 95396 }, { id: 1 }] };
    await expect(provider().seriesStructureByTvdb("371980")).rejects.toThrow(/ambiguous/);
    find = { tv_results: [{ id: "95396" }] };
    await expect(provider().seriesStructureByTvdb("371980")).rejects.toThrow(/invalid/);
  });
  it.each(["0", "-1", "1/path", "9007199254740992"])(
    "rejects invalid TVDB identity %s before HTTP",
    async (value) => {
      await expect(provider().seriesStructureByTvdb(value)).rejects.toThrow(/invalid/);
      expect(requests).toEqual([]);
    }
  );
  it("rejects mismatched identity and duplicate/invalid catalog seasons", async () => {
    detail.external_ids = { tvdb_id: 123 };
    await expect(provider().seriesStructureByTvdb("371980")).rejects.toThrow(/identity/);
    detail.external_ids = { tvdb_id: 371980 };
    detail.seasons = [{ season_number: 1 }, { season_number: 1 }];
    await expect(provider().seriesStructureByTvdb("371980")).rejects.toThrow(/season/);
    detail.seasons = [{ season_number: -1 }];
    await expect(provider().seriesStructureByTvdb("371980")).rejects.toThrow(/season/);
  });
});
