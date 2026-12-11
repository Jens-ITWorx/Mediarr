import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { GestdownAdapter, GestdownUnavailableError } from "./gestdown.js";
import {
  SUBTITLE_PROVIDER_DESCRIPTORS,
  providersForKind,
  subtitleProviderDescriptor,
} from "./descriptors.js";

/**
 * Gestdown adapter (§31). The response shapes below mirror the published OpenAPI contract
 * (`matchingSubtitles[].subtitleId/version/hearingImpaired/language/release`, `shows[].id/name`).
 * What is really under test is the adapter's judgement: exact-title preference, 423-is-not-a-failure,
 * 429-must-back-off, and never claiming evidence the provider does not supply.
 */

let server: Server;
let base: string;
let routes: Map<string, { status: number; body: string }>;

const ok = (body: string) => ({ status: 200, body });

function client(): SafeHttpClient {
  return new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
}
const adapter = () => new GestdownAdapter(client(), { baseUrl: base });

beforeEach(async () => {
  routes = new Map();
  server = createServer((req, res) => {
    const route = routes.get(req.url ?? "");
    if (!route) {
      res.writeHead(404, { "content-type": "application/json" }).end("{}");
      return;
    }
    res.writeHead(route.status, { "content-type": "application/json" }).end(route.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const SHOWS = (shows: { id: string; name: string }[]) => ok(JSON.stringify({ shows }));
const SUBS = (subs: unknown[]) => ok(JSON.stringify({ matchingSubtitles: subs }));

describe("gestdown search", () => {
  it("requires actual regional language evidence instead of copying the requested nl-be tag", async () => {
    routes.set("/shows/search/Show", SHOWS([{ id: "s", name: "Show" }]));
    routes.set(
      "/subtitles/get/s/1/1/nl-be",
      SUBS([
        { subtitleId: "missing", version: "v" },
        { subtitleId: "invalid", language: "../../nl-be" },
        { subtitleId: "nonstring", language: 1 },
        { subtitleId: "base", language: "nl" },
        { subtitleId: "regional", language: "NL-BE" },
      ])
    );
    expect(
      (
        await adapter().search({ mediaTitle: "Show", season: 1, episode: 1, languages: ["nl-be"] })
      ).map((row) => [row.downloadRef, row.language])
    ).toEqual([
      ["base", "nl"],
      ["regional", "nl-be"],
    ]);
  });
  it("resolves the show then maps the documented subtitle fields", async () => {
    routes.set("/shows/search/Severance", SHOWS([{ id: "show-1", name: "Severance" }]));
    routes.set(
      "/subtitles/get/show-1/2/3/en",
      SUBS([
        {
          subtitleId: "sub-1",
          version: "Severance.S02E03.1080p.WEB.H264-NHTFS",
          hearingImpaired: true,
          language: "English",
          release: null,
        },
      ])
    );
    const results = await adapter().search({
      mediaTitle: "Severance",
      season: 2,
      episode: 3,
      languages: ["en"],
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      language: "english",
      hearingImpaired: true,
      releaseName: "Severance.S02E03.1080p.WEB.H264-NHTFS",
      format: "srt",
      downloadRef: "sub-1",
    });
    // the provider has no forced flag and no hash matching — the adapter must not invent either
    expect(results[0]!.forced).toBe(false);
    expect(results[0]!.hashMatch).toBe(false);
  });

  it("prefers an EXACT title match over the first fuzzy result", async () => {
    routes.set(
      "/shows/search/The%20Office",
      SHOWS([
        { id: "wrong", name: "The Office (US)" },
        { id: "right", name: "The Office" },
      ])
    );
    routes.set(
      "/subtitles/get/right/1/1/en",
      SUBS([{ subtitleId: "ok", version: "v", language: "en" }])
    );
    routes.set(
      "/subtitles/get/wrong/1/1/en",
      SUBS([{ subtitleId: "bad", version: "v", language: "en" }])
    );

    const results = await adapter().search({
      mediaTitle: "The Office",
      season: 1,
      episode: 1,
      languages: ["en"],
    });
    // taking shows[0] would have written a subtitle for the wrong show next to the file
    expect(results.map((r) => r.downloadRef)).toEqual(["ok"]);
  });

  it("prefers the SuperSubtitles release string when present", async () => {
    routes.set("/shows/search/Show", SHOWS([{ id: "s", name: "Show" }]));
    routes.set(
      "/subtitles/get/s/1/1/en",
      SUBS([
        {
          subtitleId: "a",
          version: "addic7ed-version",
          release: "supersubs-release",
          language: "en",
        },
      ])
    );
    const results = await adapter().search({
      mediaTitle: "Show",
      season: 1,
      episode: 1,
      languages: ["en"],
    });
    expect(results[0]!.releaseName).toBe("supersubs-release");
  });

  it("queries every requested language", async () => {
    routes.set("/shows/search/Show", SHOWS([{ id: "s", name: "Show" }]));
    routes.set(
      "/subtitles/get/s/1/1/en",
      SUBS([{ subtitleId: "en-1", version: "v", language: "en" }])
    );
    routes.set(
      "/subtitles/get/s/1/1/fr",
      SUBS([{ subtitleId: "fr-1", version: "v", language: "fr" }])
    );
    const results = await adapter().search({
      mediaTitle: "Show",
      season: 1,
      episode: 1,
      languages: ["en", "fr"],
    });
    expect(results.map((r) => r.downloadRef).sort()).toEqual(["en-1", "fr-1"]);
  });

  it("skips subtitles with no id rather than emitting an undownloadable candidate", async () => {
    routes.set("/shows/search/Show", SHOWS([{ id: "s", name: "Show" }]));
    routes.set("/subtitles/get/s/1/1/en", SUBS([{ version: "no-id", language: "en" }]));
    expect(
      await adapter().search({ mediaTitle: "Show", season: 1, episode: 1, languages: ["en"] })
    ).toEqual([]);
  });
});

describe("gestdown declines to answer what it cannot answer", () => {
  it("returns nothing for a movie (no season/episode) instead of guessing", async () => {
    expect(await adapter().search({ mediaTitle: "Dune", languages: ["en"] })).toEqual([]);
  });

  it("does not call upstream for a title shorter than the required 3 characters", async () => {
    // no routes registered — a call would 404 and surface; an empty result proves no call was made
    expect(
      await adapter().search({ mediaTitle: "Up", season: 1, episode: 1, languages: ["en"] })
    ).toEqual([]);
  });

  it("returns nothing when the show is unknown", async () => {
    routes.set("/shows/search/Nope", SHOWS([]));
    expect(
      await adapter().search({ mediaTitle: "Nope", season: 1, episode: 1, languages: ["en"] })
    ).toEqual([]);
  });
  it("refuses fuzzy-only and ambiguous exact show identities", async () => {
    for (const shows of [
      [{ id: "wrong", name: "Show Reboot" }],
      [
        { id: "one", name: "Show" },
        { id: "two", name: "Show" },
      ],
    ]) {
      routes.set("/shows/search/Show", SHOWS(shows));
      expect(
        await adapter().search({ mediaTitle: "Show", season: 1, episode: 1, languages: ["en"] })
      ).toEqual([]);
    }
  });
});

describe("upstream status handling", () => {
  it("treats 423 (show refreshing) as an empty result, NOT a provider failure", async () => {
    routes.set("/shows/search/Show", SHOWS([{ id: "s", name: "Show" }]));
    // 423 means "come back once the show finishes refreshing" — the provider is healthy
    routes.set("/subtitles/get/s/1/1/en", { status: 423, body: "{}" });
    await expect(
      adapter().search({ mediaTitle: "Show", season: 1, episode: 1, languages: ["en"] })
    ).resolves.toEqual([]);
  });

  it("treats 404 (nothing for this episode) as an empty result", async () => {
    routes.set("/shows/search/Show", SHOWS([{ id: "s", name: "Show" }]));
    routes.set("/subtitles/get/s/1/1/en", { status: 404, body: "{}" });
    await expect(
      adapter().search({ mediaTitle: "Show", season: 1, episode: 1, languages: ["en"] })
    ).resolves.toEqual([]);
  });

  it("throws on 429 so the engine's adaptive throttle backs off", async () => {
    routes.set("/shows/search/Show", { status: 429, body: "{}" });
    await expect(
      adapter().search({ mediaTitle: "Show", season: 1, episode: 1, languages: ["en"] })
    ).rejects.toBeInstanceOf(GestdownUnavailableError);
  });

  it("throws on 429 during the subtitle fetch too", async () => {
    routes.set("/shows/search/Show", SHOWS([{ id: "s", name: "Show" }]));
    routes.set("/subtitles/get/s/1/1/en", { status: 429, body: "{}" });
    await expect(
      adapter().search({ mediaTitle: "Show", season: 1, episode: 1, languages: ["en"] })
    ).rejects.toBeInstanceOf(GestdownUnavailableError);
  });

  it("downloads subtitle bytes and reports a failed download as unavailable", async () => {
    routes.set(
      "/subtitles/download/sub-1",
      ok(["1", "00:00:01,000 --> 00:00:02,000", "Hello", ""].join("\n"))
    );
    expect(Buffer.from(await adapter().download("sub-1")).toString()).toContain("Hello");
    await expect(adapter().download("missing")).rejects.toBeInstanceOf(GestdownUnavailableError);
  });
});

describe("provider descriptors drive Studio instead of per-provider branches", () => {
  it("declares gestdown keyless, episodes-only and non-commercial", () => {
    const d = subtitleProviderDescriptor("gestdown")!;
    expect(d.keyless).toBe(true);
    expect(d.auth).toBe("none");
    expect(d.capabilities.episodes).toBe(true);
    expect(d.capabilities.movies).toBe(false);
    expect(d.capabilities.hashMatching).toBe(false);
    expect(d.usage.commercialUse).toBe("no");
    expect(d.usage.attributionRequired).toBe(true);
    expect(d.sources).toContain("addic7ed.com");
  });

  it("declares opensubtitles as key-bearing with hash matching", () => {
    const d = subtitleProviderDescriptor("opensubtitles")!;
    expect(d.auth).toBe("api-key");
    expect(d.keyless).toBe(false);
    expect(d.capabilities.hashMatching).toBe(true);
    expect(d.capabilities.movies).toBe(true);
  });

  it("selects providers by media kind so the UI never branches per provider", () => {
    expect(providersForKind("movie").map((d) => d.key)).toEqual(["opensubtitles", "podnapisi"]);
    expect(
      providersForKind("episode")
        .map((d) => d.key)
        .sort()
    ).toEqual(["gestdown", "opensubtitles", "podnapisi"]);
  });

  it("every descriptor carries the governance fields an operator needs", () => {
    for (const d of Object.values(SUBTITLE_PROVIDER_DESCRIPTORS)) {
      expect(d.label).toBeTruthy();
      expect(d.capabilities.formats.length).toBeGreaterThan(0);
      expect(["low", "medium", "high"]).toContain(d.usage.velocitySensitivity);
      expect(["yes", "no", "unclear"]).toContain(d.usage.commercialUse);
      expect(d.usage.usageNotice).toBeTruthy();
    }
  });

  it("returns null for an unknown provider rather than a fabricated descriptor", () => {
    expect(subtitleProviderDescriptor("not-a-provider")).toBeNull();
  });
});
