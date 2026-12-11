import { describe, expect, it } from "vitest";
import { HttpRequestError, type HttpRequester, type SafeRequestOptions, type SafeResponse } from "@mediarr/networking";
import { AudiobookshelfPublisher } from "./audiobookshelf.js";

const API_KEY = "abs_secret_key_do_not_leak";

interface Route {
  match: (url: string, method: string) => boolean;
  status?: number;
  body?: unknown;
  throw?: boolean;
}

function fakeHttp(routes: Route[]): { http: HttpRequester; calls: { url: string; method: string; body?: string }[] } {
  const calls: { url: string; method: string; body?: string }[] = [];
  const http: HttpRequester = {
    async request(rawUrl, options: SafeRequestOptions = {}): Promise<SafeResponse> {
      const url = String(rawUrl);
      const method = options.method ?? "GET";
      calls.push({ url, method, ...(typeof options.body === "string" ? { body: options.body } : {}) });
      const route = routes.find((r) => r.match(url, method));
      if (!route || route.throw) throw new HttpRequestError("network down", url);
      const status = route.status ?? 200;
      if (status >= 400) throw new HttpRequestError(`status ${status}`, url, status);
      const json = route.body ?? {};
      return { statusCode: status, headers: {}, body: Buffer.from(JSON.stringify(json)), url, text: () => JSON.stringify(json), json: () => json };
    },
  };
  return { http, calls };
}

const LIBRARIES = {
  libraries: [
    { id: "lib-books", name: "Audiobooks", mediaType: "book", folders: [{ fullPath: "/audiobooks" }] },
    { id: "lib-pods", name: "Podcasts", mediaType: "podcast", folders: [{ fullPath: "/podcasts" }] },
  ],
};

function publisher(routes: Route[], pathMappings?: { mediarrPath: string; absPath: string }[]) {
  const { http, calls } = fakeHttp(routes);
  return { pub: new AudiobookshelfPublisher(http, { url: "http://abs.local", apiKey: API_KEY, ...(pathMappings ? { pathMappings } : {}) }), calls };
}

describe("AudiobookshelfPublisher — health + auth", () => {
  it("reports healthy with version, and distinguishes reachable-but-key-rejected", async () => {
    const ok = publisher([
      { match: (u) => u.endsWith("/status"), body: { serverVersion: "2.17.0", isInit: true } },
      { match: (u) => u.endsWith("/api/libraries"), body: LIBRARIES },
    ]);
    const h = await ok.pub.test();
    expect(h.ok).toBe(true);
    expect(h.version).toBe("2.17.0");

    const rejected = publisher([
      { match: (u) => u.endsWith("/status"), body: {} },
      { match: (u) => u.endsWith("/api/libraries"), status: 401 },
    ]);
    const hr = await rejected.pub.test();
    expect(hr.ok).toBe(false);
    expect(hr.detail).toMatch(/key rejected/);
  });

  it("degraded/unreachable server → not ok (never throws)", async () => {
    const down = publisher([{ match: () => true, throw: true }]);
    const h = await down.pub.test();
    expect(h.ok).toBe(false);
  });

  it("SECURITY: the API key is sent only as a Bearer header, never in a URL/query", async () => {
    const { pub, calls } = publisher([
      { match: (u) => u.endsWith("/status"), body: {} },
      { match: (u) => u.endsWith("/api/libraries"), body: LIBRARIES },
    ]);
    await pub.test();
    await pub.libraries();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.url).not.toContain(API_KEY);
  });
});

describe("library detection + path mapping", () => {
  it("distinguishes book vs podcast libraries", async () => {
    const { pub } = publisher([{ match: (u) => u.endsWith("/api/libraries"), body: LIBRARIES }]);
    expect((await pub.librariesOfType("book")).map((l) => l.id)).toEqual(["lib-books"]);
    expect((await pub.librariesOfType("podcast")).map((l) => l.id)).toEqual(["lib-pods"]);
  });

  it("maps a Mediarr path to the ABS-visible path (longest prefix)", () => {
    const { pub } = publisher([], [{ mediarrPath: "/data/media/audiobooks", absPath: "/audiobooks" }]);
    expect(pub.mapPath("/data/media/audiobooks/Author/Book/Book.m4b")).toBe("/audiobooks/Author/Book/Book.m4b");
    expect(pub.mapPath("/unmapped/x.m4b")).toBe("/unmapped/x.m4b"); // shared mount → unchanged
  });
});

describe("publish + reconcile (idempotent, no delete/re-add)", () => {
  const routesFor = (items: { id: string; path: string }[]): Route[] => [
    { match: (u) => u.endsWith("/api/libraries"), body: LIBRARIES },
    { match: (u, m) => /\/scan$/.test(u) && m === "POST", body: { success: true } },
    { match: (u) => /\/items/.test(u), body: { results: items } },
  ];

  it("publishes an audiobook: maps → scans the book library → reconciles the item", async () => {
    const { pub, calls } = publisher(routesFor([{ id: "item-1", path: "/audiobooks/Sanderson/The Way of Kings" }]), [{ mediarrPath: "/lib/audiobooks", absPath: "/audiobooks" }]);
    const res = await pub.publish({ mediarrPath: "/lib/audiobooks/Sanderson/The Way of Kings", mediaType: "book" });
    expect(res.published).toBe(true);
    expect(res.libraryId).toBe("lib-books");
    expect(res.itemId).toBe("item-1");
    expect(res.scanned).toBe(true);
    expect(calls.some((c) => /\/scan$/.test(c.url) && c.method === "POST")).toBe(true);
    // never a delete/re-add — no DELETE calls
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("closes the podcast residual: same publisher publishes an episode to the podcast library", async () => {
    const { pub } = publisher(routesFor([{ id: "pod-1", path: "/podcasts/The Daily" }]), [{ mediarrPath: "/lib/podcasts", absPath: "/podcasts" }]);
    const res = await pub.publish({ mediarrPath: "/lib/podcasts/The Daily/2024-03-03 - Monday.mp3", mediaType: "podcast" });
    expect(res.published).toBe(true);
    expect(res.libraryId).toBe("lib-pods");
  });

  it("republish is idempotent: a second publish re-scans and finds the same item (no duplicate/re-add)", async () => {
    const { pub, calls } = publisher(routesFor([{ id: "item-1", path: "/audiobooks/Sanderson/The Way of Kings" }]), [{ mediarrPath: "/lib/audiobooks", absPath: "/audiobooks" }]);
    const first = await pub.publish({ mediarrPath: "/lib/audiobooks/Sanderson/The Way of Kings", mediaType: "book" });
    const second = await pub.publish({ mediarrPath: "/lib/audiobooks/Sanderson/The Way of Kings", mediaType: "book" });
    expect(first.itemId).toBe(second.itemId);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(calls.filter((c) => /\/scan$/.test(c.url)).length).toBe(2);
  });

  it("a path with no matching ABS library is reported, not silently published", async () => {
    const { pub } = publisher(routesFor([]), [{ mediarrPath: "/lib/audiobooks", absPath: "/audiobooks" }]);
    const res = await pub.publish({ mediarrPath: "/elsewhere/x.m4b", mediaType: "book" });
    expect(res.published).toBe(false);
    expect(res.note).toMatch(/no Audiobookshelf library/);
  });
});

describe("FE090 listening progress (read-only)", () => {
  it("reads progress for the key's user and answers null when never started", async () => {
    const { pub, calls } = publisher([
      {
        match: (u, m) => m === "GET" && u.endsWith("/api/me/progress/li-1"),
        body: { progress: 0.42, currentTime: 3600, duration: 8571, isFinished: false, lastUpdate: 1_762_700_000_000 },
      },
      { match: (u) => u.endsWith("/api/me/progress/li-2"), status: 404 },
    ]);
    expect(await pub.progress("li-1")).toEqual({
      progress: 0.42,
      currentTimeSeconds: 3600,
      durationSeconds: 8571,
      finished: false,
      lastUpdate: new Date(1_762_700_000_000).toISOString(),
    });
    expect(await pub.progress("li-2")).toBeNull();
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });
});
