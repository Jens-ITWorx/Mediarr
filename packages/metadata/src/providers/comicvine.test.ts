import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { ComicVineProvider } from "./comicvine.js";
import { CredentialMissingError, RateLimitError } from "../governance.js";

/**
 * ComicVine adapter contract/mock tests: volume/issue mapping, tricky issue numbering, partial
 * metadata, and rate-limit handling. Live validation is a credential-gated smoke test that skips
 * with an explicit reason when COMICVINE_API_KEY is absent.
 */

const VOLUME = {
  id: 18166,
  name: "The Sandman",
  deck: "Neil Gaiman's classic.",
  description: "<p>Dream of the <b>Endless</b>.</p>",
  start_year: "1989",
  count_of_issues: 75,
  publisher: { id: 364, name: "DC Comics" },
  image: { original_url: "https://comicvine/img/sandman.jpg" },
};

const withKey = (base: string, key = "cvkey") =>
  new ComicVineProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), {
    getApiKey: async () => key,
    endpoint: base,
  });

describe("ComicVineProvider (mock)", () => {
  let server: Server;
  let base: string;
  let mode: "ok" | "rate-http-420" | "rate-body-107" = "ok";
  let issueNumber: string | number | null = "1";
  let searchResults: unknown[];

  beforeEach(async () => {
    mode = "ok";
    issueNumber = "1";
    searchResults = [{ ...VOLUME, start_year: "1989" }];
    server = createServer((req: IncomingMessage, res) => {
      const url = new URL(req.url ?? "", base);
      if (mode === "rate-http-420") {
        res.writeHead(420, { "content-type": "application/json" }).end("{}");
        return;
      }
      const envelope = (results: unknown, extra: Record<string, unknown> = {}) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "OK", status_code: 1, results, ...extra }));
      if (mode === "rate-body-107")
        return envelope(null, { error: "rate limit exceeded", status_code: 107 });

      const p = url.pathname;
      if (p === "/search") return envelope(searchResults);
      if (p === "/volume/4050-18166") return envelope(VOLUME);
      if (p === "/issue/4000-6789" || p === "/issue/4000-1234")
        return envelope({
          id: 6789,
          name: "Sound and Fury",
          issue_number: issueNumber, // varies per test: decimal, special, missing
          cover_date: "1990-05-01",
          description: "<p>The finale.</p>",
          volume: { id: 18166, name: "The Sandman" },
          image: { original_url: "https://comicvine/img/issue.jpg" },
          person_credits: [{ name: "Neil Gaiman", role: "writer" }, { name: "Kelley Jones" }],
        });
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => server.close());

  it("throws CredentialMissingError (a clean skip) when no key is configured", async () => {
    const provider = new ComicVineProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
      {
        getApiKey: async () => null,
        endpoint: base,
      }
    );
    await expect(provider.fetch({ domain: "comic", title: "Sandman" })).rejects.toBeInstanceOf(
      CredentialMissingError
    );
  });

  it("maps an exact volume id with publisher + stripped HTML description", async () => {
    const result = await withKey(base).fetch({ domain: "comic", aliasValue: "4050-18166" });
    expect(result.fields.title).toBe("The Sandman");
    expect(result.fields.overview).toBe("Dream of the Endless.");
    expect(result.fields.year).toBe(1989);
    expect(result.fields.issueCount).toBe(75);
    expect(result.fields.publisher).toBe("DC Comics");
    expect(result.fields.cover).toBe("https://comicvine/img/sandman.jpg");
    expect(result.aliases).toEqual([
      { namespace: "comic", value: "4050-18166" },
      { namespace: "comicvine-publisher", value: "364" },
    ]);
  });

  it("refuses title-only metadata lookup so it cannot alias the first or year-matched result", async () => {
    await expect(
      withKey(base).fetch({ domain: "comic", title: "The Sandman", year: 1989 })
    ).rejects.toThrow(/exact ComicVine volume id is required/);
  });

  it("returns bounded explicit volume candidates with distinct exact ComicVine identities", async () => {
    searchResults = [
      { ...VOLUME, id: 18166, start_year: "1989" },
      {
        ...VOLUME,
        id: 99221,
        name: "The Sandman",
        start_year: "2018",
        publisher: { id: 1, name: "DC Comics" },
      },
    ];
    const candidates = await withKey(base).searchVolumes("Sandman");
    expect(candidates).toEqual([
      expect.objectContaining({
        id: "4050-18166",
        title: "The Sandman",
        year: 1989,
        publisher: "DC Comics",
        issueCount: 75,
      }),
      expect.objectContaining({
        id: "4050-99221",
        title: "The Sandman",
        year: 2018,
        publisher: "DC Comics",
      }),
    ]);
    await expect(withKey(base).searchVolumes("x")).rejects.toThrow(/2–120/);
    await expect(withKey(base).searchVolumes("x".repeat(121))).rejects.toThrow(/2–120/);
  });

  it("keeps no results empty and preserves ComicVine rate-limit failures during candidate search", async () => {
    searchResults = [];
    expect(await withKey(base).searchVolumes("No matching volume")).toEqual([]);
    mode = "rate-http-420";
    const err = await withKey(base)
      .searchVolumes("Sandman")
      .catch((error) => error);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.source).toBe("http-transport");
  });

  it("maps an issue and links it back to its volume + creators", async () => {
    const result = await withKey(base).fetch({ domain: "comic", aliasValue: "4000-6789" });
    expect(result.fields.title).toBe("Sound and Fury");
    expect(result.fields.releaseDate).toBe("1990-05-01");
    expect(result.fields.creators).toEqual(["Neil Gaiman (writer)", "Kelley Jones"]);
    await expect(withKey(base).fetch({ domain: "comic", aliasValue: "4000-1234" })).rejects.toThrow(
      "exact requested id"
    );
    expect(result.fields.issueCreatorCredits).toEqual({
      issueId: "4000-6789",
      complete: true,
      credits: [
        { name: "Neil Gaiman", role: "writer" },
        { name: "Kelley Jones", role: null },
      ],
    });
    expect(result.aliases).toEqual([
      { namespace: "comic-issue", value: "4000-6789" },
      { namespace: "comic", value: "4050-18166" },
    ]);
  });

  it("keeps decimal / special / missing issue numbers as raw strings (never coerces)", async () => {
    for (const raw of ["1.5", "½", "Annual 1", "0"]) {
      issueNumber = raw;
      const result = await withKey(base).fetch({ domain: "comic", aliasValue: "4000-6789" });
      expect(result.fields.issueNumber).toBe(raw);
    }
    // missing issue number: the field is simply omitted (partial metadata tolerated)
    issueNumber = null;
    const result = await withKey(base).fetch({ domain: "comic", aliasValue: "4000-6789" });
    expect("issueNumber" in result.fields).toBe(false);
  });

  it("raises an HTTP-TRANSPORT RateLimitError on an HTTP 420 over-limit response", async () => {
    mode = "rate-http-420";
    const provider = new ComicVineProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }),
      {
        getApiKey: async () => "cvkey",
        endpoint: base,
      }
    );
    const err = await provider.fetch({ domain: "comic", aliasValue: "4050-18166" }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.source).toBe("http-transport");
    expect(err.statusCode).toBe(420);
  });

  it("raises a PROVIDER-PAYLOAD RateLimitError on a body status_code 107 (not treated as HTTP)", async () => {
    mode = "rate-body-107";
    const err = await withKey(base)
      .fetch({ domain: "comic", aliasValue: "4050-18166" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.source).toBe("provider-payload"); // 107 is an application code returned with HTTP 200
    expect(err.statusCode).toBe(107);
  });
});

// -- credential-gated LIVE smoke test ---------------------------------------
const CV_LIVE_KEY = process.env.COMICVINE_API_KEY;
describe("ComicVine live smoke (credential-gated)", () => {
  it.skipIf(!CV_LIVE_KEY)("COMICVINE_LIVE: fetches a real volume", async () => {
    const provider = new ComicVineProvider(new SafeHttpClient({ allowPrivateHosts: [] }), {
      getApiKey: async () => CV_LIVE_KEY ?? null,
    });
    const result = await provider.fetch({ domain: "comic", aliasValue: "4050-18166" }); // The Sandman
    expect(typeof result.fields.title).toBe("string");
  });
});
