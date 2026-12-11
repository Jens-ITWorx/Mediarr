import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository, IdentityRepository, FileAssetRepository } from "@mediarr/domain";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { SecretBox } from "@mediarr/config";
import { ProviderCredentialStore } from "@mediarr/metadata";
import { pollTraktDeviceCode, reportTraktCollection, syncTraktWatched, traktAccessToken, traktLinked, traktRelinkRequired, unlinkTrakt, type TraktCredentials } from "./trakt.js";
import { movieWatchStates } from "./watchState.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

function memoryCredentials(initial: Record<string, string>): TraktCredentials & { values: Record<string, string> } {
  const values = { ...initial };
  return {
    values,
    async resolve(_provider, key) {
      return values[key] || null;
    },
    async set(_provider, secrets) {
      for (const [key, value] of Object.entries(secrets)) {
        if (value === "") delete values[key];
        else values[key] = value;
      }
    },
  };
}

function fakeHttp(routes: Record<string, unknown>, calls: { url: string; method: string; body?: string }[] = []): HttpRequester {
  return {
    async request(url, options = {}) {
      const key = `${options.method ?? "GET"} ${String(url)}`;
      calls.push({ url: String(url), method: options.method ?? "GET", ...(typeof options.body === "string" ? { body: options.body } : {}) });
      if (!(key in routes)) throw Object.assign(new Error(`unexpected ${key}`), { statusCode: 404 });
      const answer = routes[key];
      if (answer instanceof Error) throw answer;
      return { statusCode: 200, headers: {}, body: Buffer.alloc(0), url: String(url), text: () => "", json: () => answer };
    },
  };
}

const LINKED = {
  TRAKT_CLIENT_ID: "client",
  TRAKT_CLIENT_SECRET: "secret",
  TRAKT_ACCESS_TOKEN: "access",
  TRAKT_REFRESH_TOKEN: "refresh",
  TRAKT_TOKEN_EXPIRES_AT: new Date(Date.now() + 30 * 86_400_000).toISOString(),
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("FE092/FE094 Trakt", () => {
  it("singleflights refresh and refuses a late refresh result after explicit unlink or device relink", async () => {
    for (const action of ["unlink", "relink", "relink-rejection"] as const) {
      const credentials = memoryCredentials({ ...LINKED, TRAKT_TOKEN_EXPIRES_AT: "2020-01-01T00:00:00Z" });
      const started = deferred(), finish = deferred();
      let requests = 0;
      const refreshed = fakeHttp({ "POST https://api.trakt.tv/oauth/token": action === "relink-rejection"
        ? new HttpRequestError("Old refresh rejected", "https://api.trakt.tv/oauth/token", 400)
        : { access_token: "old-refresh-result", refresh_token: "rotated-old", expires_in: 7_776_000 } });
      const http: HttpRequester = { request: async (url, options) => { requests++; started.resolve(); await finish.promise; return refreshed.request(url, options); } };
      const first = traktAccessToken(http, credentials), second = traktAccessToken(http, credentials);
      await started.promise;
      expect(requests).toBe(1);
      if (action === "unlink") await unlinkTrakt(credentials);
      else await pollTraktDeviceCode(fakeHttp({ "POST https://api.trakt.tv/oauth/device/token": {
        access_token: "new-device-account", refresh_token: "new-device-refresh", expires_in: 7_776_000,
      } }), credentials, "new-device");
      finish.resolve();
      expect(await Promise.all([first, second])).toEqual([null, null]);
      expect(credentials.values.TRAKT_ACCESS_TOKEN).toBe(action === "unlink" ? undefined : "new-device-account");
      expect(await traktRelinkRequired(credentials)).toBe(false);
    }
  });

  it("does not let a device approval response relink an explicitly unlinked account", async () => {
    const credentials = memoryCredentials(LINKED), started = deferred(), finish = deferred();
    const approved = fakeHttp({ "POST https://api.trakt.tv/oauth/device/token": {
      access_token: "stale-device", refresh_token: "stale-refresh", expires_in: 7_776_000,
    } });
    const pending = pollTraktDeviceCode({ request: async (url, options) => {
      started.resolve(); await finish.promise; return approved.request(url, options);
    } }, credentials, "old-device");
    await started.promise;
    await unlinkTrakt(credentials);
    finish.resolve();
    expect(await pending).toBe("denied");
    expect(await traktLinked(credentials)).toBe(false);
  });

  it("does not commit approved device credentials when the serialized pre-link handoff fails", async () => {
    const credentials = memoryCredentials(LINKED);
    const approved = fakeHttp({ "POST https://api.trakt.tv/oauth/device/token": {
      access_token: "new-device", refresh_token: "new-refresh", expires_in: 7_776_000,
    } });
    await expect(pollTraktDeviceCode(approved, credentials, "device", async () => { throw new Error("handoff unavailable"); }))
      .rejects.toThrow("handoff unavailable");
    expect(credentials.values.TRAKT_ACCESS_TOKEN).toBe(LINKED.TRAKT_ACCESS_TOKEN);
    expect(credentials.values.TRAKT_REFRESH_TOKEN).toBe(LINKED.TRAKT_REFRESH_TOKEN);
  });

  it("persists real refresh rejection in the sealed credential store and suppresses env-token fallback across restart", async () => {
    const box = new SecretBox("trakt-test-master-key-at-least-32-characters");
    const credentials = new ProviderCredentialStore(ctx.handle.db, (key) => LINKED[key as keyof typeof LINKED], box);
    await credentials.set("trakt", { ...LINKED, TRAKT_TOKEN_EXPIRES_AT: "2020-01-01T00:00:00Z" });
    const rejected = fakeHttp({ "POST https://api.trakt.tv/oauth/token": new HttpRequestError("Rejected", "https://api.trakt.tv/oauth/token", 400) });
    expect(await traktAccessToken(rejected, credentials)).toBeNull();
    expect(await traktRelinkRequired(credentials)).toBe(true);
    const stored = await ctx.handle.db.selectFrom("metadata_provider_credentials").select("secrets").where("provider", "=", "trakt").executeTakeFirstOrThrow();
    expect(stored.secrets).toMatch(/^enc:v1:/);
    expect(stored.secrets).not.toContain("relink_required");
    expect(await credentials.status("trakt", ["TRAKT_LINK_STATE"])).toEqual([{ key: "TRAKT_LINK_STATE", configured: true, source: "store" }]);
    const restarted = new ProviderCredentialStore(ctx.handle.db, (key) => LINKED[key as keyof typeof LINKED], box);
    expect(await traktLinked(restarted)).toBe(false);
    expect(await traktAccessToken(fakeHttp({}), restarted)).toBeNull();
  });

  it.each([429, 500, "transport", "lookalike"])("retains credentials after unproven refresh failure %s", async (failure) => {
    const credentials = memoryCredentials({ ...LINKED, TRAKT_TOKEN_EXPIRES_AT: "2020-01-01T00:00:00Z" });
    const error = typeof failure === "number" ? new HttpRequestError("Temporary", "https://api.trakt.tv/oauth/token", failure)
      : failure === "lookalike" ? Object.assign(new Error("Not a proven HTTP rejection"), { statusCode: 400 }) : new TypeError("connection lost");
    await expect(traktAccessToken(fakeHttp({ "POST https://api.trakt.tv/oauth/token": error }), credentials)).rejects.toBe(error);
    expect(credentials.values.TRAKT_REFRESH_TOKEN).toBe("refresh");
    expect(await traktRelinkRequired(credentials)).toBe(false);
  });

  it("marks an authenticated watched API 401 as relink required without replacing watched state", async () => {
    const credentials = memoryCredentials(LINKED);
    const movieId = await new MovieRepository(ctx.handle.db).create({ title: "Watched" });
    await ctx.handle.db.insertInto("trakt_watched").values({ identity_id: movieId, kind: "movie", plays: 2,
      last_watched_at: null, synced_at: new Date().toISOString() }).execute();
    const result = await syncTraktWatched(ctx.handle.db, fakeHttp({ "GET https://api.trakt.tv/sync/watched/movies":
      new HttpRequestError("Unauthorized", "https://api.trakt.tv/sync/watched/movies", 401) }), credentials);
    expect(result.linked).toBe(false);
    expect(await traktRelinkRequired(credentials)).toBe(true);
    expect(await traktLinked(credentials)).toBe(false);
    expect((await ctx.handle.db.selectFrom("trakt_watched").select("identity_id").execute()).map((row) => row.identity_id)).toEqual([movieId]);
  });
  it("stores tokens only once the device code is approved", async () => {
    const credentials = memoryCredentials({ TRAKT_CLIENT_ID: "client", TRAKT_CLIENT_SECRET: "secret" });
    const pending = fakeHttp({ "POST https://api.trakt.tv/oauth/device/token": Object.assign(new Error("pending"), { statusCode: 400 }) });
    expect(await pollTraktDeviceCode(pending, credentials, "device")).toBe("pending");
    expect(credentials.values.TRAKT_ACCESS_TOKEN).toBeUndefined();
    const approved = fakeHttp({
      "POST https://api.trakt.tv/oauth/device/token": { access_token: "a1", refresh_token: "r1", expires_in: 7_776_000, created_at: 1_800_000_000 },
    });
    expect(await pollTraktDeviceCode(approved, credentials, "device")).toBe("linked");
    expect(credentials.values).toMatchObject({ TRAKT_ACCESS_TOKEN: "a1", TRAKT_REFRESH_TOKEN: "r1" });
  });

  it("refreshes a token that is about to expire", async () => {
    const credentials = memoryCredentials({ ...LINKED, TRAKT_TOKEN_EXPIRES_AT: new Date(Date.now() + 3_600_000).toISOString() });
    const calls: { url: string; method: string }[] = [];
    const http = fakeHttp({ "POST https://api.trakt.tv/oauth/token": { access_token: "a2", refresh_token: "r2", expires_in: 7_776_000 } }, calls);
    expect(await Promise.all([traktAccessToken(http, credentials), traktAccessToken(http, credentials)]))
      .toEqual([{ clientId: "client", accessToken: "a2" }, { clientId: "client", accessToken: "a2" }]);
    expect(calls).toHaveLength(1);
    expect(credentials.values.TRAKT_REFRESH_TOKEN).toBe("r2");
  });

  it("maps watched movies and episodes to Mediarr identities and shows them as watched", async () => {
    const db = ctx.handle.db;
    const movies = new MovieRepository(db);
    const identities = new IdentityRepository(db);
    const movieId = await movies.create({ title: "Example", year: 2020, monitored: true });
    await identities.setExternalAlias(movieId, { provider: "tmdb", namespace: "movie", value: "603" });
    const series = new SeriesRepository(db);
    const seriesId = await series.create({ title: "Show", year: 2020, monitored: true });
    await identities.setExternalAlias(seriesId, { provider: "tvdb", namespace: "series", value: "81189" });
    const episodeId = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2, title: "Two" });
    const http = fakeHttp({
      "GET https://api.trakt.tv/sync/watched/movies": [{ plays: 2, last_watched_at: "2026-01-01T00:00:00.000Z", movie: { ids: { tmdb: 603 } } }, { movie: { ids: { tmdb: 1 } } }],
      "GET https://api.trakt.tv/sync/watched/shows": [{ show: { ids: { tvdb: 81189 } }, seasons: [{ number: 1, episodes: [{ number: 2, plays: 1 }, { number: 9 }] }] }],
    });
    expect(await syncTraktWatched(db, http, memoryCredentials(LINKED))).toEqual({ linked: true, movies: 1, episodes: 1 });
    const rows = await db.selectFrom("trakt_watched").select(["identity_id", "kind", "plays"]).orderBy("kind").execute();
    expect(rows).toEqual([
      { identity_id: episodeId, kind: "episode", plays: 1 },
      { identity_id: movieId, kind: "movie", plays: 2 },
    ]);
    // presentation needs a present file; without one the movie stays without a watch state
    expect((await movieWatchStates(db, [movieId])).get(movieId)).toBeUndefined();
    // not linked: nothing is read
    expect(await syncTraktWatched(db, fakeHttp({}), memoryCredentials({ TRAKT_CLIENT_ID: "client" }))).toEqual({ linked: false, movies: 0, episodes: 0 });
  });

  it("reports the collection only when switched on, adding only", async () => {
    const db = ctx.handle.db;
    const calls: { url: string; method: string; body?: string }[] = [];
    const http = fakeHttp({ "POST https://api.trakt.tv/sync/collection": { added: {} } }, calls);
    expect(await reportTraktCollection(db, http, memoryCredentials(LINKED))).toEqual({ reported: false, movies: 0, shows: 0 });
    await db.insertInto("app_settings").values({ key: "trakt.reportCollection", value: "1", updated_at: new Date().toISOString() }).execute();
    expect(await reportTraktCollection(db, http, memoryCredentials(LINKED))).toEqual({ reported: true, movies: 0, shows: 0 });
    expect(calls).toEqual([]);
  });

  it("continues a collection beyond 5000 aliases, skips invalid provider IDs, and never advances a failed handoff", async () => {
    const db = ctx.handle.db, at = new Date().toISOString();
    const asset = await new FileAssetRepository(db).upsertByPath({ path: "synthetic-trakt-collection.mkv", sizeBytes: 1 });
    const ids = Array.from({ length: 5002 }, (_, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      await db.insertInto("media_identities").values(batch.map((id) => ({ id, kind: "movie" as const, created_at: at, updated_at: at }))).execute();
      await db.insertInto("movies").values(batch.map((identity_id) => ({ identity_id, title: "Synthetic", sort_title: "synthetic", year: null,
        status: "released" as const, monitored: 1, monitor_policy: null, representation_profile_id: null, added_at: at, updated_at: at }))).execute();
      await db.insertInto("movie_editions").values(batch.map((id) => ({ id, movie_identity_id: id, name: null, is_default: 1, created_at: at }))).execute();
      await db.insertInto("movie_edition_files").values(batch.map((id) => ({ edition_id: id, file_asset_id: asset.id }))).execute();
      await db.insertInto("external_aliases").values(batch.map((id, index) => ({ id, identity_id: id, provider: "tmdb", namespace: "movie",
        value: offset + index === 0 ? "invalid-provider-id" : String(offset + index + 1), confidence: 1, verified_at: at, created_at: at }))).execute();
    }
    await db.insertInto("app_settings").values({ key: "trakt.reportCollection", value: "1", updated_at: at }).execute();
    await expect(reportTraktCollection(db, fakeHttp({ "POST https://api.trakt.tv/sync/collection":
      new HttpRequestError("Temporary", "https://api.trakt.tv/sync/collection", 503) }), memoryCredentials(LINKED))).rejects.toThrow("Temporary");
    expect(await db.selectFrom("app_settings").select("key").where("key", "=", "trakt.collection.cursor").executeTakeFirst()).toBeUndefined();
    const calls: { url: string; method: string; body?: string }[] = [];
    const http = fakeHttp({ "POST https://api.trakt.tv/sync/collection": { added: {} } }, calls);
    expect((await reportTraktCollection(db, http, memoryCredentials(LINKED))).movies).toBe(4999);
    // Fresh service/credentials objects continue from the same durable cursor.
    expect((await reportTraktCollection(db, http, memoryCredentials(LINKED))).movies).toBe(2);
    const last = JSON.parse(calls.at(-1)!.body!);
    expect(last).toEqual({ movies: [{ ids: { tmdb: 5001 } }, { ids: { tmdb: 5002 } }], shows: [] });
    expect(calls.every((call) => call.method === "POST" && call.url.endsWith("/sync/collection"))).toBe(true);
  });
});
