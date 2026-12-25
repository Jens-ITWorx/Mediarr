import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { TmdbProvider } from "./tmdb.js";
import { CredentialMissingError, MetadataNoMatchError, RateLimitError } from "../governance.js";

/**
 * TMDB adapter contract/mock tests. Live validation is a separate credential-gated smoke test
 * (bottom) that SKIPS with an explicit reason when TMDB_API_KEY is absent — a skipped live test
 * is never counted as a functional pass.
 */

const MOVIE = {
  id: 603,
  title: "The Matrix",
  overview: "A hacker learns the truth.",
  release_date: "1999-03-30",
  runtime: 136,
  tagline: "Welcome to the Real World.",
  status: "Released",
  genres: [{ name: "Action" }, { name: "Science Fiction" }],
  poster_path: "/poster.jpg",
  backdrop_path: "/backdrop.jpg",
  belongs_to_collection: { id: 2344, name: "The Matrix Collection" },
  external_ids: { imdb_id: "tt0133093" },
  alternative_titles: {
    titles: [
      { iso_3166_1: "DE", title: "Matrix" },
      { iso_3166_1: "US", title: "The Matrix" },
    ],
  },
  release_dates: {
    results: [
      {
        iso_3166_1: "US",
        release_dates: [
          { type: 3, release_date: "1999-03-31T00:00:00.000Z", certification: "R" },
          { type: 4, release_date: "1999-09-21T00:00:00.000Z" },
        ],
      },
    ],
  },
};

const SERIES = {
  id: 1399,
  name: "Game of Thrones",
  overview: "Nobles fight for a throne.",
  first_air_date: "2011-04-17",
  status: "Ended",
  genres: [{ name: "Drama" }],
  number_of_seasons: 8,
  number_of_episodes: 73,
  networks: [{ name: "HBO" }],
  episode_run_time: [0, 57],
  poster_path: "/got.jpg",
  external_ids: { imdb_id: "tt0944947", tvdb_id: 121361 },
  alternative_titles: { results: [{ iso_3166_1: "FR", title: "Le Trône de fer" }] },
};

const COLLECTION = {
  id: 2344,
  name: "The Matrix Collection",
  overview: "The Matrix films.",
  poster_path: "/matrix-collection.jpg",
  parts: [
    { id: 603, title: "The Matrix", release_date: "1999-03-30" },
    { id: 604, title: "The Matrix Reloaded", release_date: "2003-05-15" },
  ],
};

const EXTERNAL_EPISODE = { id: 336228, show_id: 4630, season_number: 6, episode_number: 16 };

describe("TmdbProvider (mock)", () => {
  let server: Server;
  let base: string;
  let lastAuth: { query: string | null; bearer: string | undefined } | null = null;
  let rateLimit = false;
  let malformedPayload: unknown = undefined;
  let externalEpisodePayload: unknown;
  let externalEpisodeLookups: number;
  const withKey = () =>
    new TmdbProvider(http(), { getApiKey: async () => "v3key", endpoint: base });
  const http = () => new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });

  let paths: string[];
  let lastSearch: string | null;
  beforeEach(async () => {
    rateLimit = false;
    malformedPayload = undefined;
    externalEpisodePayload = { tv_episode_results: [EXTERNAL_EPISODE] };
    externalEpisodeLookups = 0;
    lastAuth = null;
    paths = [];
    lastSearch = null;
    server = createServer((req: IncomingMessage, res) => {
      const url = new URL(req.url ?? "", base);
      lastAuth = {
        query: url.searchParams.get("api_key"),
        bearer: req.headers["authorization"] as string | undefined,
      };
      if (rateLimit) {
        res.writeHead(429, { "retry-after": "5", "content-type": "application/json" }).end("{}");
        return;
      }
      const send = (body: unknown) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      const p = url.pathname;
      paths.push(p);
      if (p.startsWith("/search/")) lastSearch = url.searchParams.get("query");
      if (p === "/find/121361") return send({ tv_results: [{ id: 1399 }] });
      if (p === "/find/999") return send({ tv_results: [] });
      if (p === "/find/1492031" && url.searchParams.get("external_source") === "tvdb_id") {
        externalEpisodeLookups++;
        return send(externalEpisodePayload);
      }
      if (malformedPayload !== undefined && p.startsWith("/search/")) return send(malformedPayload);
      if (url.searchParams.get("query") === "Fixture no catalog match")
        return send({ results: [] });
      if (p === "/search/movie") return send({ results: [{ id: 603 }] });
      if (p === "/movie/603") return send(MOVIE);
      if (p === "/search/tv") return send({ results: [{ id: 1399 }] });
      if (p === "/tv/1399") return send(SERIES);
      if (p === "/tv/1399/episode_groups") return send({ id: 1399, results: [{ id: "dvd-fixture", name: "DVD order", type: 3, episode_count: 2, group_count: 1 }] });
      if (p === "/tv/episode_group/dvd-fixture") return send({ id: "dvd-fixture", name: "DVD order", type: 3, episode_count: 2, group_count: 1, groups: [{ id: "disc-1", name: "Season 1", order: 1, episodes: [{ id: 102, order: 0, season_number: 1, episode_number: 2 }, { id: 101, order: 1, season_number: 1, episode_number: 1 }] }] });
      if (p === "/collection/2344") return send(COLLECTION);
      res
        .writeHead(404, { "content-type": "application/json" })
        .end(JSON.stringify({ status_message: "not found" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => server.close());
  it("reads provider episode order identities and retains explicit provider season/episode ordinals", async () => {
    expect(await withKey().seriesEpisodeOrders("1399")).toEqual([{ id: "dvd-fixture", name: "DVD order", type: 3, episodeCount: 2, groupCount: 1 }]);
    const detail = await withKey().episodeOrderDetails("dvd-fixture");
    expect(detail.groups[0]).toMatchObject({ order: 1, episodes: [{ id: "102", order: 0, season: 1, episode: 2 }, { id: "101", order: 1, season: 1, episode: 1 }] });
    await expect(withKey().episodeOrderDetails("../outside")).rejects.toThrow(/invalid episode order identity/);
  });

  it("resolves the exact TVDB episode through one authenticated TMDB external lookup", async () => {
    await expect(withKey().episodeIdentityByTvdb("1492031")).resolves.toEqual({
      tmdbEpisodeId: "336228",
      tmdbSeriesId: "4630",
      season: 6,
      episode: 16,
    });
    expect(lastAuth?.query).toBe("v3key");
    expect(externalEpisodeLookups).toBe(1);
  });

  it("raises a metadata no-match for an empty episode result even when a series matched", async () => {
    externalEpisodePayload = { tv_episode_results: [], tv_results: [{ id: 4630 }] };
    await expect(withKey().episodeIdentityByTvdb("1492031")).rejects.toBeInstanceOf(
      MetadataNoMatchError
    );
  });

  it("refuses even duplicate copies of the same episode result", async () => {
    externalEpisodePayload = { tv_episode_results: [EXTERNAL_EPISODE, EXTERNAL_EPISODE] };
    await expect(withKey().episodeIdentityByTvdb("1492031")).rejects.toThrow(
      "tmdb: ambiguous external episode identity"
    );
  });

  it.each([
    null,
    { tv_results: [{ id: 4630 }] },
    { tv_episode_results: [null] },
    { tv_episode_results: [{ ...EXTERNAL_EPISODE, id: "336228" }] },
    { tv_episode_results: [{ ...EXTERNAL_EPISODE, show_id: 0 }] },
    { tv_episode_results: [{ ...EXTERNAL_EPISODE, season_number: -1 }] },
    { tv_episode_results: [{ ...EXTERNAL_EPISODE, episode_number: 0 }] },
  ])("rejects malformed external episode evidence: %j", async (payload) => {
    externalEpisodePayload = payload;
    await expect(withKey().episodeIdentityByTvdb("1492031")).rejects.toThrow(/invalid external/);
  });

  it("accepts season zero and rejects a malformed TVDB episode input before I/O", async () => {
    externalEpisodePayload = { tv_episode_results: [{ ...EXTERNAL_EPISODE, season_number: 0 }] };
    await expect(withKey().episodeIdentityByTvdb("1492031")).resolves.toMatchObject({ season: 0 });
    await expect(withKey().episodeIdentityByTvdb("1492031/../1492031")).rejects.toThrow(
      "tmdb: invalid TVDB episode identity"
    );
    expect(externalEpisodeLookups).toBe(1);
  });

  it("throws CredentialMissingError (a skip, not an outage) when no key is configured", async () => {
    const provider = new TmdbProvider(http(), { getApiKey: async () => null, endpoint: base });
    await expect(provider.fetch({ domain: "movie", title: "The Matrix" })).rejects.toBeInstanceOf(
      CredentialMissingError
    );
  });

  it("distinguishes an empty catalog result from provider failure", async () => {
    await expect(
      withKey().fetch({ domain: "movie", title: "Fixture no catalog match" })
    ).rejects.toBeInstanceOf(MetadataNoMatchError);
  });

  it.each([
    null,
    {},
    { results: null },
    { results: {} },
    { results: "" },
    { results: [null] },
    { results: [{}] },
    { results: [{ id: "603" }] },
    { results: [{ id: 0 }] },
    { results: [{ id: -1 }] },
    { results: [{ id: 1.5 }] },
  ])("rejects malformed catalog responses as provider errors: %j", async (payload) => {
    malformedPayload = payload;
    await expect(withKey().fetch({ domain: "movie", title: "Fixture malformed" })).rejects.toThrow(
      "tmdb: malformed"
    );
  });

  it("maps a movie (search -> details) with external ids, alt titles, artwork, availability, collection", async () => {
    const result = await withKey().fetch({ domain: "movie", title: "The Matrix", year: 1999 });
    expect(result.fields.title).toBe("The Matrix");
    expect(result.fields.year).toBe(1999);
    expect(result.fields.runtime).toBe(136);
    expect(result.fields.genres).toEqual(["Action", "Science Fiction"]);
    expect(result.fields.poster).toBe("https://image.tmdb.org/t/p/original/poster.jpg");
    expect(result.fields.alternateTitles).toEqual(["Matrix", "The Matrix"]);
    expect(result.fields.availability).toEqual([
      { region: "US", date: "1999-03-31T00:00:00.000Z", type: 3, certification: "R" },
      { region: "US", date: "1999-09-21T00:00:00.000Z", type: 4, certification: "R" },
    ]);
    expect(result.aliases).toEqual([
      { namespace: "movie", value: "603" },
      { namespace: "imdb", value: "tt0133093" },
      { namespace: "collection", value: "2344" },
    ]);
  });

  it("maps a series and surfaces the TheTVDB id as cross-provider mapping evidence", async () => {
    const result = await withKey().fetch({ domain: "series", title: "Game of Thrones" });
    expect(result.fields.title).toBe("Game of Thrones");
    expect(result.fields.seasonCount).toBe(8);
    expect(result.fields.episodeCount).toBe(73);
    expect(result.fields.network).toBe("HBO");
    expect(result.fields.runtime).toBe(57);
    expect(result.aliases).toEqual([
      { namespace: "series", value: "1399" },
      { namespace: "imdb", value: "tt0944947" },
      { namespace: "tvdb", value: "121361" },
    ]);
  });

  it("finds a series through its TheTVDB id, without a title search", async () => {
    const result = await withKey().fetch({ domain: "series", tvdbId: "121361", title: "No such title (2011)", year: 2011 });
    expect(result.fields.title).toBe("Game of Thrones");
    expect(result.confidence).toBe(0.95);
    expect(paths.filter((p) => p.startsWith("/search/"))).toEqual([]);
  });

  it("falls back to the title for an unknown TheTVDB id, but refuses a hit that names another one", async () => {
    await expect(
      withKey().fetch({ domain: "series", tvdbId: "999", title: "Game of Thrones" })
    ).rejects.toBeInstanceOf(MetadataNoMatchError);
    expect(paths).toContain("/search/tv");
  });

  it("drops the year a library title repeats before searching", async () => {
    await withKey().fetch({ domain: "series", title: "Game of Thrones (2011)", year: 2011 });
    expect(lastSearch).toBe("Game of Thrones");
    await withKey().fetch({ domain: "movie", title: "Blade Runner (2049)", year: 2017 });
    expect(lastSearch).toBe("Blade Runner (2049)");
  });

  it("maps collection membership with stable provider ids and add-ready titles/years", async () => {
    const result = await withKey().fetch({ domain: "collection", aliasValue: "2344" });
    expect(result.fields.parts).toEqual(["603", "604"]);
    expect(result.fields.partDetails).toEqual([
      { providerId: "603", title: "The Matrix", year: 1999 },
      { providerId: "604", title: "The Matrix Reloaded", year: 2003 },
    ]);
    expect(result.aliases).toEqual([{ namespace: "collection", value: "2344" }]);
  });

  it("sends a v3 key as the api_key query param (redacted in logs by the client)", async () => {
    await withKey().fetch({ domain: "movie", aliasValue: "603" });
    expect(lastAuth?.query).toBe("v3key");
    expect(lastAuth?.bearer).toBeUndefined();
  });

  it("sends a v4 read-access token (JWT) as a Bearer header, never in the URL", async () => {
    const provider = new TmdbProvider(http(), {
      getApiKey: async () => "eyJhbGciOi.fake.jwt",
      endpoint: base,
    });
    await provider.fetch({ domain: "movie", aliasValue: "603" });
    expect(lastAuth?.bearer).toBe("Bearer eyJhbGciOi.fake.jwt");
    expect(lastAuth?.query).toBeNull();
  });

  it("treats a removed TMDB id (HTTP 404) as a catalog no-match, not a provider failure", async () => {
    await expect(
      withKey().fetch({ domain: "series", aliasValue: "335211" })
    ).rejects.toBeInstanceOf(MetadataNoMatchError);
  });

  it("treats a removed series as a no-match in the episode sync reads too", async () => {
    await expect(withKey().seriesStructure("335211")).rejects.toBeInstanceOf(MetadataNoMatchError);
    await expect(withKey().seasonEpisodes("335211", 1)).rejects.toBeInstanceOf(MetadataNoMatchError);
  });

  it("raises RateLimitError on HTTP 429 so the governor backs off", async () => {
    rateLimit = true;
    const provider = new TmdbProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }),
      {
        getApiKey: async () => "v3key",
        endpoint: base,
      }
    );
    await expect(provider.fetch({ domain: "movie", aliasValue: "603" })).rejects.toBeInstanceOf(
      RateLimitError
    );
  });
});

// -- credential-gated LIVE smoke test ---------------------------------------
// Runs a real TMDB call ONLY when TMDB_API_KEY is set; otherwise SKIPPED with a clear reason.
// A skipped live test is reported as skipped, never as a functional pass.
const TMDB_LIVE_KEY = process.env.TMDB_API_KEY;
describe("TMDB live smoke (credential-gated)", () => {
  it.skipIf(!TMDB_LIVE_KEY)("TMDB_LIVE: fetches the real movie id 603 (The Matrix)", async () => {
    const provider = new TmdbProvider(new SafeHttpClient({ allowPrivateHosts: [] }), {
      getApiKey: async () => TMDB_LIVE_KEY ?? null,
    });
    const result = await provider.fetch({ domain: "movie", aliasValue: "603" });
    expect(result.fields.title).toBe("The Matrix");
    expect(result.aliases?.some((a) => a.namespace === "imdb" && a.value === "tt0133093")).toBe(
      true
    );
  });
});
