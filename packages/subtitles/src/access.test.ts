import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@mediarr/database";
import { SafeHttpClient } from "@mediarr/networking";
import {
  normalizeProviderCookie,
  PROVIDER_CHALLENGE_GUIDANCE,
  PROVIDER_MAX_COOLDOWN_MS,
  ProviderAccessHttp,
  ProviderChallengeError,
  ProviderHealthRegistry,
} from "./access.js";
import { SubtitleEngine } from "./engine.js";
import { GestdownAdapter } from "./gestdown.js";

/** Master TODO 186 — provider cookie binding, browser-check classification and cooldown. */

let provider: Server;
let other: Server;
let providerBase: string;
let otherBase: string;
const seen: { server: "provider" | "other"; url: string; headers: IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  other = createServer((req, res) => {
    seen.push({ server: "other", url: req.url ?? "", headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  provider = createServer((req, res) => {
    seen.push({ server: "provider", url: req.url ?? "", headers: req.headers });
    if (req.url === "/redirect-away") {
      res.writeHead(302, { location: `${otherBase}/landing` }).end();
    } else if (req.url === "/cf-403") {
      res
        .writeHead(403, { "content-type": "text/html", server: "cloudflare" })
        .end(
          '<html><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/g/orchestrate"></script></html>'
        );
    } else if (req.url === "/cf-200") {
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          '<html><title>Just a moment...</title><script>window._cf_chl_opt={cvId:"3"};</script></html>'
        );
    } else if (req.url === "/jsd-503") {
      res
        .writeHead(503, { "content-type": "text/html", server: "cloudflare" })
        .end(
          '<html><title>Maintenance</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></html>'
        );
    } else if (req.url === "/plain-403") {
      res
        .writeHead(403, { "content-type": "text/html" })
        .end("<html><title>Forbidden</title></html>");
    } else if (req.url?.startsWith("/shows/search/")) {
      res
        .writeHead(503, { "content-type": "text/html", "cf-mitigated": "challenge" })
        .end("<html>checking your browser</html>");
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    }
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  providerBase = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => provider.close(() => r()));
  await new Promise<void>((r) => other.close(() => r()));
});

const inner = () => new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
const COOKIE = "cf_clearance=abc123; session=s3cr3t";

describe("ProviderAccessHttp cookie binding", () => {
  it("sends the cookie only to the provider's own origin", async () => {
    const http = new ProviderAccessHttp(inner(), {
      provider: "gestdown",
      baseUrl: `${providerBase}/api`,
      cookie: COOKIE,
    });
    seen.length = 0;
    await http.request(`${providerBase}/anything`);
    // a provider-supplied link elsewhere (and a caller-supplied cookie for it) carries no cookie
    await http.request(`${otherBase}/download`, { headers: { cookie: "smuggled=1" } });
    expect(seen[0]).toMatchObject({ server: "provider" });
    expect(seen[0]!.headers.cookie).toBe(COOKIE);
    expect(seen[1]).toMatchObject({ server: "other" });
    expect(seen[1]!.headers.cookie).toBeUndefined();
    expect(http.sendsCookieTo(`${providerBase}/x`)).toBe(true);
    expect(http.sendsCookieTo(`${otherBase}/x`)).toBe(false);
  });

  it("drops the cookie when the provider redirects to another host", async () => {
    const http = new ProviderAccessHttp(inner(), {
      provider: "gestdown",
      baseUrl: providerBase,
      cookie: COOKIE,
    });
    seen.length = 0;
    await http.request(`${providerBase}/redirect-away`);
    expect(seen.map((s) => s.server)).toEqual(["provider", "other"]);
    expect(seen[0]!.headers.cookie).toBe(COOKIE);
    expect(seen[1]!.headers.cookie).toBeUndefined();
  });

  it("sends nothing extra without a configured cookie", async () => {
    const http = new ProviderAccessHttp(inner(), { provider: "gestdown", baseUrl: providerBase });
    seen.length = 0;
    await http.request(`${providerBase}/anything`);
    expect(seen[0]!.headers.cookie).toBeUndefined();
  });
});

describe("ProviderAccessHttp challenge classification", () => {
  const http = () =>
    new ProviderAccessHttp(inner(), {
      provider: "gestdown",
      baseUrl: providerBase,
      cookie: COOKIE,
    });

  it("classifies challenge pages (error or 2xx interstitial) and never echoes the cookie", async () => {
    for (const route of ["/cf-403", "/cf-200"]) {
      const err = await http()
        .request(`${providerBase}${route}`)
        .catch((e: unknown) => e);
      expect(err, route).toBeInstanceOf(ProviderChallengeError);
      expect((err as ProviderChallengeError).challenge).toBe("cloudflare");
      expect((err as Error).message).toContain(PROVIDER_CHALLENGE_GUIDANCE);
      expect((err as Error).message).not.toContain("s3cr3t");
    }
  });

  it("leaves a maintenance 503 with Cloudflare's injected JS detections as an HTTP error", async () => {
    const err = await http()
      .request(`${providerBase}/jsd-503`)
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ProviderChallengeError);
    expect((err as { statusCode?: number }).statusCode).toBe(503);
  });

  it("leaves an ordinary 403 as an HTTP error", async () => {
    const err = await http()
      .request(`${providerBase}/plain-403`)
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ProviderChallengeError);
    expect((err as { statusCode?: number }).statusCode).toBe(403);
  });
});

describe("normalizeProviderCookie", () => {
  it("accepts a cookie header value and strips a copied Cookie: prefix", () => {
    expect(normalizeProviderCookie("  Cookie: a=1; b=2 ")).toBe("a=1; b=2");
    expect(normalizeProviderCookie("cf_clearance=x")).toBe("cf_clearance=x");
  });
  it("refuses header injection and garbage", () => {
    for (const bad of [
      "",
      "a=1\r\nX-Evil: 1",
      "a=1\nb=2",
      "novalue",
      "=x",
      "x".repeat(9000) + "=1",
    ])
      expect(() => normalizeProviderCookie(bad), JSON.stringify(bad.slice(0, 20))).toThrow();
  });
});

describe("engine cooldown on a challenge", () => {
  it("backs a challenged provider off to the maximum cooldown instead of retrying", async () => {
    let now = Date.parse("2026-10-28T12:00:00Z");
    const health = new ProviderHealthRegistry(() => now);
    const adapter = new GestdownAdapter(
      new ProviderAccessHttp(inner(), {
        provider: "gestdown",
        baseUrl: providerBase,
        cookie: COOKIE,
      }),
      { baseUrl: providerBase }
    );
    const search = vi.spyOn(adapter, "search");
    const engine = () => {
      const e = new SubtitleEngine({} as Db, undefined, undefined, health);
      e.register(adapter, 0);
      return e;
    };
    const run = (e: SubtitleEngine) =>
      e.search(
        {
          language: "en",
          forced: "no",
          hearingImpaired: "also",
          cutoffScore: 90,
          minScore: 0,
        } as never,
        { releaseTitle: "Show.S01E01", releaseGroup: null, season: 1, episode: 1 },
        { equivalences: {} },
        { mediaTitle: "Some Show", season: 1, episode: 1 }
      );
    const first = await run(engine());
    expect(first.providerErrors).toHaveLength(1);
    expect(first.providerErrors[0]).toMatchObject({ provider: "gestdown", kind: "challenge" });
    expect(Date.parse(first.providerErrors[0]!.throttledUntil!)).toBe(
      now + PROVIDER_MAX_COOLDOWN_MS
    );
    expect(health.snapshot("gestdown")).toMatchObject({
      state: "challenge",
      challenge: { kind: "cloudflare", guidance: PROVIDER_CHALLENGE_GUIDANCE },
    });

    // a NEW engine instance (the runtime builds one per search) still honours the shared cooldown
    now += 60_000;
    const second = await run(engine());
    expect(search).toHaveBeenCalledTimes(1);
    expect(second.providerErrors[0]).toMatchObject({ kind: "challenge" });
    expect(second.providerErrors[0]!.error).toMatch(/browser check/);

    // after the cooldown, or once the operator refreshes access (reset), it may try again
    health.reset("gestdown");
    await run(engine());
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("keeps the adaptive backoff for ordinary failures", () => {
    const now = 1_000_000;
    const health = new ProviderHealthRegistry(() => now);
    expect(health.recordFailure("x", new Error("boom")).throttledUntil).toBe(now + 60_000);
    expect(health.recordFailure("x", new Error("boom")).throttledUntil).toBe(now + 240_000);
    expect(health.snapshot("x")).toMatchObject({ state: "cooling_down", lastError: "boom" });
    health.recordSuccess("x");
    expect(health.snapshot("x")).toMatchObject({ state: "ok", cooldownUntil: null });
  });
});
