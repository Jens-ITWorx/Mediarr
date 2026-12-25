import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { TvdbProvider } from "./tvdb.js";
import { CredentialMissingError, CredentialRejectedError, MetadataNoMatchError } from "../governance.js";

/**
 * TheTVDB adapter contract/mock tests: the login handshake (apikey [+ pin] -> bearer token),
 * series mapping, and cross-provider remoteIds evidence (imdb / tmdb). Live validation is a
 * credential-gated smoke test that skips with an explicit reason when TVDB_API_KEY is absent.
 */

const SERIES_EXTENDED = {
  id: 121361,
  name: "Game of Thrones",
  overview: "Nobles fight for the Iron Throne.",
  year: "2011",
  firstAired: "2011-04-17",
  status: { name: "Ended" },
  image: "https://artworks.thetvdb.com/banners/posters/121361-1.jpg",
  genres: [{ name: "Drama" }, { name: "Fantasy" }],
  aliases: [
    { language: "fra", name: "Le Trône de fer" },
    { language: "spa", name: "Juego de Tronos" },
  ],
  remoteIds: [
    { id: "tt0944947", sourceName: "IMDB" },
    { id: "1399", sourceName: "TheMovieDB.com" },
    { id: "ignored", sourceName: "Fan Site" },
  ],
};

describe("TvdbProvider (mock)", () => {
  let server: Server;
  let base: string;
  let loginCount = 0;
  let rejectNextGet = false;
  let lastLoginBody: { apikey?: string; pin?: string } | null = null;

  const withKey = (opts: { pin?: string } = {}) =>
    new TvdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
      getApiKey: async () => "tvdbkey",
      ...(opts.pin ? { getPin: async () => opts.pin! } : {}),
      endpoint: base,
    });

  beforeEach(async () => {
    loginCount = 0;
    rejectNextGet = false;
    lastLoginBody = null;
    server = createServer((req: IncomingMessage, res) => {
      const url = new URL(req.url ?? "", base);
      if (req.method === "POST" && url.pathname === "/login") {
        let body = "";
        req.on("data", (c: Buffer) => (body += c.toString()));
        req.on("end", () => {
          loginCount++;
          lastLoginBody = JSON.parse(body || "{}");
          if (lastLoginBody?.apikey === "invalid-fixture-key") {
            res.writeHead(401).end("{}");
            return;
          }
          if (lastLoginBody?.apikey === "malformed-token-key") {
            res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify({ status: "success", data: { token: { invalid: true } } }));
            return;
          }
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ status: "success", data: { token: "session-token" } }));
        });
        return;
      }
      const auth = req.headers["authorization"];
      if (rejectNextGet || auth !== "Bearer session-token") {
        rejectNextGet = false;
        res
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ status: "failure" }));
        return;
      }
      if (url.pathname === "/search") {
        if (url.searchParams.get("query")?.startsWith("Invalid ID ")) {
          const value = url.searchParams.get("query")!.slice("Invalid ID ".length);
          const item = value === "missing" ? {} : { tvdb_id: value };
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ status: "success", data: [item] }));
          return;
        }
        if (url.searchParams.get("query") === "Malformed fixture") {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ status: "success" }));
          return;
        }
        if (url.searchParams.get("query") === "No match fixture") {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ status: "success", data: [] }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            status: "success",
            data: [{ tvdb_id: "121361", name: "Game of Thrones" }],
          })
        );
        return;
      }
      if (url.pathname === "/series/121361/extended") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ status: "success", data: SERIES_EXTENDED }));
        return;
      }
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => server.close());

  it("throws CredentialMissingError so the TV domain stays functional without TVDB", async () => {
    const provider = new TvdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
      getApiKey: async () => null,
      endpoint: base,
    });
    await expect(
      provider.fetch({ domain: "series", title: "Game of Thrones" })
    ).rejects.toBeInstanceOf(CredentialMissingError);
  });

  it("logs in, maps a series, and surfaces imdb/tmdb remoteIds as mapping evidence", async () => {
    const result = await withKey().fetch({ domain: "series", aliasValue: "121361" });
    expect(result.fields.title).toBe("Game of Thrones");
    expect(result.fields.year).toBe(2011);
    expect(result.fields.status).toBe("Ended");
    expect(result.fields.genres).toEqual(["Drama", "Fantasy"]);
    expect(result.fields.alternateTitles).toEqual(["Le Trône de fer", "Juego de Tronos"]);
    expect(result.aliases).toEqual([
      { namespace: "series", value: "121361" },
      { namespace: "imdb", value: "tt0944947" },
      { namespace: "tmdb", value: "1399" },
    ]);
  });

  it("sends the subscriber PIN in the login handshake when configured", async () => {
    await withKey({ pin: "ABCD1234" }).fetch({ domain: "series", aliasValue: "121361" });
    expect(lastLoginBody).toEqual({ apikey: "tvdbkey", pin: "ABCD1234" });
  });

  it("caches the session token across requests (one login for several fetches)", async () => {
    const provider = withKey();
    await provider.fetch({ domain: "series", aliasValue: "121361" });
    await provider.fetch({ domain: "series", title: "Game of Thrones" });
    expect(loginCount).toBe(1);
  });

  it("refreshes an expired bearer token once after HTTP401", async () => {
    const provider = withKey();
    await provider.fetch({ domain: "series", aliasValue: "121361" });
    rejectNextGet = true;
    await provider.fetch({ domain: "series", aliasValue: "121361" });
    expect(loginCount).toBe(2);
  });

  it("refreshes the cached token when either API key or subscriber PIN changes", async () => {
    let key = "first-key";
    let pin: string | null = null;
    const provider = new TvdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
      getApiKey: async () => key,
      getPin: async () => pin,
      endpoint: base,
    });
    await provider.fetch({ domain: "series", aliasValue: "121361" });
    key = "second-key";
    await provider.fetch({ domain: "series", aliasValue: "121361" });
    pin = "subscriber-fixture-pin";
    await provider.fetch({ domain: "series", aliasValue: "121361" });
    expect(loginCount).toBe(3);
    expect(lastLoginBody).toEqual({ apikey: key, pin });
  });

  it("distinguishes valid empty search results from rejected credentials", async () => {
    await expect(withKey().fetch({ domain: "series", title: "Malformed fixture" })).rejects.toThrow(
      "invalid search response"
    );
    await expect(
      withKey().fetch({ domain: "series", title: "No match fixture" })
    ).rejects.toBeInstanceOf(MetadataNoMatchError);
    const provider = new TvdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
      getApiKey: async () => "invalid-fixture-key",
      endpoint: base,
    });
    // A refused key is its own error: the orchestrator skips TVDB instead of failing the job.
    await expect(provider.fetch({ domain: "series", aliasValue: "121361" })).rejects.toBeInstanceOf(
      CredentialRejectedError
    );
  });

  it("keeps malformed catalog IDs and login tokens as provider failures", async () => {
    for (const id of ["missing", "0", "-2", "abc", "series-0", "1.5"]) {
      await expect(
        withKey().fetch({ domain: "series", title: "Invalid ID " + id })
      ).rejects.toThrow("invalid series identifier");
    }
    const provider = new TvdbProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
      getApiKey: async () => "malformed-token-key",
      endpoint: base,
    });
    await expect(provider.fetch({ domain: "series", aliasValue: "121361" })).rejects.toThrow(
      "login did not return a token"
    );
  });
});

// -- credential-gated LIVE smoke test ---------------------------------------
const TVDB_LIVE_KEY = process.env.TVDB_API_KEY;
describe("TheTVDB live smoke (credential-gated)", () => {
  it.skipIf(!TVDB_LIVE_KEY)("TVDB_LIVE: logs in and fetches a real series", async () => {
    const provider = new TvdbProvider(new SafeHttpClient({ allowPrivateHosts: [] }), {
      getApiKey: async () => TVDB_LIVE_KEY ?? null,
      ...(process.env.TVDB_PIN ? { getPin: async () => process.env.TVDB_PIN ?? null } : {}),
    });
    const result = await provider.fetch({ domain: "series", aliasValue: "121361" }); // Game of Thrones
    expect(typeof result.fields.title).toBe("string");
  });
});
