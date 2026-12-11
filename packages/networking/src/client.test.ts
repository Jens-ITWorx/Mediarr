import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BlockedTargetError, CircuitOpenError, HttpRequestError, SafeHttpClient, detectChallenge } from "./index.js";

let server: http.Server;
let baseUrl: string;
/** second local server on a different port = a different origin (for cross-origin redirect tests) */
let otherServer: http.Server;
let otherBaseUrl: string;
let hits: Record<string, number>;
const magnetLocation = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Episode";

beforeAll(async () => {
  hits = {};
  otherServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.headers));
  });
  await new Promise<void>((resolve) => otherServer.listen(0, "127.0.0.1", resolve));
  otherBaseUrl = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;

  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const route = url.pathname;
    hits[route] = (hits[route] ?? 0) + 1;

    if (route === "/ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hello: "world" }));
    } else if (route === "/big") {
      res.writeHead(200);
      res.end(Buffer.alloc(64 * 1024, "a"));
    } else if (route === "/flaky") {
      if ((hits[route] ?? 0) < 3) {
        res.writeHead(503);
        res.end("try later");
      } else {
        res.writeHead(200);
        res.end("recovered");
      }
    } else if (route === "/slow") {
      // never responds; relies on client timeout
    } else if (route.startsWith("/redirect-chain/")) {
      const statuses = route.slice("/redirect-chain/".length).split("/");
      const status = Number(statuses.shift());
      res.writeHead(status, { location: statuses.length ? `/redirect-chain/${statuses.join("/")}` : "/ok" });
      res.end();
    } else if (route === "/redirect-304") {
      res.writeHead(308, { location: "/unchanged" });
      res.end();
    } else if (route === "/unchanged") {
      res.writeHead(304);
      res.end();
    } else if (route === "/empty-redirect") {
      res.writeHead(302, { location: "" });
      res.end();
    } else if (route === "/redirect") {
      res.writeHead(302, { location: "/ok" });
      res.end();
    } else if (route === "/release-link") {
      res.writeHead(302, { location: "/provider-download" });
      res.end();
    } else if (route === "/provider-download") {
      res.writeHead(301, { location: magnetLocation });
      res.end();
    } else if (route === "/redirect-private") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      res.end();
    } else if (route === "/redirect-loop") {
      res.writeHead(302, { location: "/redirect-loop" });
      res.end();
    } else if (route === "/echo-headers") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.headers));
    } else if (route === "/redirect-same-origin") {
      res.writeHead(302, { location: "/echo-headers" });
      res.end();
    } else if (route === "/redirect-cross-origin") {
      res.writeHead(302, { location: `${otherBaseUrl}/echo-headers` });
      res.end();
    } else if (route === "/redirect-no-location") {
      res.writeHead(302);
      res.end("gone nowhere");
    } else if (route === "/gone") {
      res.writeHead(410);
      res.end("subscription expired");
    } else if (route === "/jsd-503") {
      // an ordinary maintenance page carrying Cloudflare's injected JavaScript detections
      res.writeHead(503, { "content-type": "text/html", server: "cloudflare" });
      res.end(
        '<html><head><title>Maintenance</title></head><body>Back soon<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>'
      );
    } else if (route === "/cf-challenge-403") {
      res.writeHead(403, { "content-type": "text/html", server: "cloudflare" });
      res.end(
        '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={cvId:"3"};</script></body></html>'
      );
    } else if (route === "/cf-challenge-503") {
      res.writeHead(503, { "content-type": "text/html", server: "cloudflare" });
      res.end(
        '<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={cvId:"3"};</script></body></html>'
      );
    } else if (route === "/always-500") {
      res.writeHead(500);
      res.end("boom");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => otherServer.close(() => resolve()));
});

function makeClient(overrides: Partial<ConstructorParameters<typeof SafeHttpClient>[0]> = {}) {
  return new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 2, ...overrides });
}

describe("SafeHttpClient", () => {
  it("performs a basic GET and parses JSON", async () => {
    const client = makeClient();
    const res = await client.request(`${baseUrl}/ok`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ hello: "world" });
    await client.close();
  });

  it("blocks loopback targets when not allowlisted", async () => {
    const client = new SafeHttpClient({ allowPrivateHosts: [] });
    await expect(client.request(`${baseUrl}/ok`)).rejects.toThrow(BlockedTargetError);
    // also via hostname that resolves to loopback
    const port = new URL(baseUrl).port;
    await expect(client.request(`http://localhost:${port}/ok`)).rejects.toThrow(BlockedTargetError);
    await client.close();
  });

  it("enforces the response size cap", async () => {
    const client = makeClient();
    await expect(client.request(`${baseUrl}/big`, { maxResponseBytes: 1024 })).rejects.toThrow(
      /exceeded/
    );
    await client.close();
  });

  it("times out requests that never respond", async () => {
    const client = makeClient({ retries: 0 });
    await expect(client.request(`${baseUrl}/slow`, { timeoutMs: 300 })).rejects.toThrow(
      HttpRequestError
    );
    await client.close();
  }, 10_000);

  it("retries idempotent requests on 503 and succeeds", async () => {
    const client = makeClient();
    const res = await client.request(`${baseUrl}/flaky`);
    expect(res.text()).toBe("recovered");
    expect(hits["/flaky"]).toBe(3);
    await client.close();
  });

  it("does not retry POST", async () => {
    hits["/always-500"] = 0;
    const client = makeClient();
    await expect(
      client.request(`${baseUrl}/always-500`, { method: "POST", body: "x" })
    ).rejects.toThrow(HttpRequestError);
    expect(hits["/always-500"]).toBe(1);
    await client.close();
  });

  it("follows same-host redirects", async () => {
    const client = makeClient();
    const res = await client.request(`${baseUrl}/redirect`);
    expect(res.json()).toEqual({ hello: "world" });
    await client.close();
  });

  it("returns an empty-Location redirect as-is instead of looping on the same URL", async () => {
    const client = makeClient({ retries: 0 });
    try {
      const response = await client.request(`${baseUrl}/empty-redirect`, { redirect: "capture-magnet" });
      expect(response.statusCode).toBe(302);
      expect(hits["/empty-redirect"]).toBe(1);
    } finally {
      await client.close();
    }
  });

  it("can return a release's terminal magnet redirect after bounded HTTP redirects", async () => {
    const client = makeClient({ retries: 0 });
    try {
      expect(await client.request(`${baseUrl}/release-link`, { redirect: "capture-magnet" }))
        .toMatchObject({ statusCode: 301, headers: { location: magnetLocation } });
      await expect(client.request(`${baseUrl}/release-link`)).rejects.toThrow(BlockedTargetError);
      await expect(client.request(`${baseUrl}/redirect-private`, { redirect: "capture-magnet" }))
        .rejects.toThrow(BlockedTargetError);
    } finally {
      await client.close();
    }
  });

  it("proves a permanent move only when every followed hop is 301 or 308, including a final 304", async () => {
    const client = makeClient();
    try {
      for (const [chain, permanent] of [["301/308", true], ["301/302/308", false], ["307", false]] as const) {
        const response = await client.request(`${baseUrl}/redirect-chain/${chain}`);
        expect(response.permanentRedirect).toBe(permanent);
        expect(response.json()).toEqual({ hello: "world" });
      }
      expect((await client.request(`${baseUrl}/ok`)).permanentRedirect).toBe(false);
      const unchanged = await client.request(`${baseUrl}/redirect-304`);
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.permanentRedirect).toBe(true);
    } finally { await client.close(); }
  });

  it("returns manual redirects without following and preserves the default zero-hop rejection", async () => {
    const client = makeClient({ retries: 0, maxRedirects: 0 });
    try {
      const before = hits["/ok"] ?? 0;
      const res = await client.request(`${baseUrl}/redirect`, { redirect: "manual" });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("/ok");
      expect(hits["/ok"] ?? 0).toBe(before);
      await expect(client.request(`${baseUrl}/redirect`)).rejects.toThrow(/redirects/i);
      expect(hits["/ok"] ?? 0).toBe(before);
      expect((await client.request(`${baseUrl}/ok`, { redirect: "manual" })).json()).toEqual({
        hello: "world",
      });
    } finally {
      await client.close();
    }
  });

  it("keeps credential headers across same-origin redirects", async () => {
    const client = makeClient();
    const res = await client.request(`${baseUrl}/redirect-same-origin`, {
      headers: { authorization: "Bearer top-secret", accept: "application/json" },
    });
    const seen = res.json() as Record<string, string>;
    expect(seen["authorization"]).toBe("Bearer top-secret");
    expect(seen["accept"]).toBe("application/json");
    await client.close();
  });

  it("strips credential headers when a redirect crosses origins", async () => {
    const client = makeClient();
    const res = await client.request(`${baseUrl}/redirect-cross-origin`, {
      headers: {
        authorization: "Bearer top-secret",
        "x-api-key": "indexer-key",
        cookie: "session=abc",
        "X-Plex-Token": "plex-token",
        accept: "application/json",
        "content-type": "text/plain",
      },
    });
    const seen = res.json() as Record<string, string>;
    // credentials must not reach the second origin
    expect(seen["authorization"]).toBeUndefined();
    expect(seen["x-api-key"]).toBeUndefined();
    expect(seen["cookie"]).toBeUndefined();
    expect(seen["x-plex-token"]).toBeUndefined();
    // non-credential headers survive the hop
    expect(seen["accept"]).toBe("application/json");
    expect(seen["content-type"]).toBe("text/plain");
    await client.close();
  });

  it("returns a 3xx without a Location header as-is", async () => {
    const client = makeClient();
    const res = await client.request(`${baseUrl}/redirect-no-location`);
    expect(res.statusCode).toBe(302);
    expect(res.text()).toBe("gone nowhere");
    await client.close();
  });

  it("blocks redirects to private targets", async () => {
    const client = makeClient({ retries: 0 });
    await expect(client.request(`${baseUrl}/redirect-private`)).rejects.toThrow(BlockedTargetError);
    await client.close();
  });

  it("bounds redirect chains", async () => {
    const client = makeClient({ retries: 0, maxRedirects: 2 });
    await expect(client.request(`${baseUrl}/redirect-loop`)).rejects.toThrow(/redirects/i);
    await client.close();
  });

  it("opens the circuit after consecutive failures", async () => {
    const client = makeClient({ retries: 0, breakerThreshold: 3, breakerCooldownMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      await expect(client.request(`${baseUrl}/always-500`)).rejects.toThrow(HttpRequestError);
    }
    await expect(client.request(`${baseUrl}/ok`)).rejects.toThrow(CircuitOpenError);
    await client.close();
  });

  it("counts 410 toward the breaker by default", async () => {
    const client = makeClient({ retries: 0, breakerThreshold: 3, breakerCooldownMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      await expect(client.request(`${baseUrl}/gone`)).rejects.toThrow(HttpRequestError);
    }
    await expect(client.request(`${baseUrl}/ok`)).rejects.toThrow(CircuitOpenError);
    await client.close();
  });

  it("does not open the breaker on opt-in neutral statuses, which still reject", async () => {
    const client = makeClient({
      retries: 0,
      breakerThreshold: 3,
      breakerCooldownMs: 60_000,
      breakerNeutralStatuses: [404, 410],
    });
    for (let i = 0; i < 6; i++) {
      const err = (await client.request(`${baseUrl}/gone`).catch((e: unknown) => e)) as HttpRequestError;
      expect(err).toBeInstanceOf(HttpRequestError);
      expect(err.statusCode).toBe(410);
    }
    expect((await client.request(`${baseUrl}/ok`)).statusCode).toBe(200);
    // real failures still open it
    for (let i = 0; i < 3; i++) {
      await expect(client.request(`${baseUrl}/always-500`)).rejects.toThrow(HttpRequestError);
    }
    await expect(client.request(`${baseUrl}/ok`)).rejects.toThrow(CircuitOpenError);
    await client.close();
  });

  it("keeps retrying a 503 that only carries Cloudflare's injected JS detections", async () => {
    const client = makeClient({ retries: 2 });
    hits["/jsd-503"] = 0;
    const err = (await client.request(`${baseUrl}/jsd-503`).catch((e: unknown) => e)) as HttpRequestError;
    expect(err).toBeInstanceOf(HttpRequestError);
    expect(err.statusCode).toBe(503);
    expect(hits["/jsd-503"]).toBe(3);
    await client.close();
  });

  it("never retries a real Cloudflare challenge page", async () => {
    const client = makeClient({ retries: 2 });
    hits["/cf-challenge-503"] = 0;
    const err = (await client.request(`${baseUrl}/cf-challenge-503`).catch((e: unknown) => e)) as HttpRequestError;
    expect(err.statusCode).toBe(503);
    expect(hits["/cf-challenge-503"]).toBe(1);
    const forbidden = (await client.request(`${baseUrl}/cf-challenge-403`).catch((e: unknown) => e)) as HttpRequestError;
    expect(forbidden.statusCode).toBe(403);
    expect(detectChallenge({ status: 403, headers: forbidden.headers, body: forbidden.bodyExcerpt })).toBe("cloudflare");
    await client.close();
  });
});
