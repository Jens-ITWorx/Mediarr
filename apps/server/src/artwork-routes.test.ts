import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { artworkPresence } from "./routes/artwork.js";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createCanvas } from "@napi-rs/canvas";

/**
 * The artwork route resolves and proxies a URL Mediarr stored during metadata enrichment. Its one
 * security-critical property: it must ONLY fetch an allowlisted https host, so it can never be
 * turned into an open proxy for arbitrary or internal targets. These cases all reject BEFORE any
 * network call, so the suite is hermetic; the happy-path fetch is covered by browser validation.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

async function seedArtField(identityId: string, field: string, value: string): Promise<void> {
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values({ id: identityId, kind: "movie", created_at: nowIso(), updated_at: nowIso() })
    .onConflict((oc) => oc.doNothing())
    .execute();
  await dbCtx.handle.db
    .insertInto("metadata_fields")
    .values({
      identity_id: identityId,
      field,
      value: JSON.stringify(value),
      source_provider: "tmdb",
      source_id: null,
      fetched_at: nowIso(),
      confidence: 0.9,
      locked: 0,
      locked_at: null,
      stale: 0,
    })
    .execute();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-artwork-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("artwork proxy", () => {
  it("serves provider cover fields through the same-origin bounded cache", async () => {
    await seedArtField("book-cover", "cover", "https://covers.openlibrary.org/b/id/8231856-L.jpg");
    const request = vi
      .spyOn(SafeHttpClient.prototype, "request")
      .mockResolvedValue({
        statusCode: 200,
        headers: { "content-type": "image/jpeg" },
        body: Buffer.from([255, 216, 255, 217]),
        url: "https://covers.openlibrary.org/b/id/8231856-L.jpg",
        text: () => "",
        json: () => ({}),
      });
    try {
      expect(await artworkPresence(dbCtx.handle.db, ["book-cover"], "poster")).toEqual(
        new Set(["book-cover"])
      );
      const first = await app.inject({
        method: "GET",
        url: "/api/v1/artwork/poster/book-cover",
        headers: { cookie },
      });
      const cached = await app.inject({
        method: "GET",
        url: "/api/v1/artwork/poster/book-cover",
        headers: { cookie },
      });
      expect(first.statusCode).toBe(200);
      expect(cached.rawPayload).toEqual(first.rawPayload);
      // Owner decision 2026-11-05: non-Adult artwork may stay in the browser's private cache.
      expect(first.headers["cache-control"]).toBe("private, max-age=86400");
      expect(first.headers.etag).toMatch(/^"[\w-]{27}"$/);
      expect(request).toHaveBeenCalledTimes(1);

      // Revalidation answers 304 without the image.
      const revalidated = await app.inject({
        method: "GET",
        url: "/api/v1/artwork/poster/book-cover",
        headers: { cookie, "if-none-match": String(first.headers.etag) },
      });
      expect(revalidated.statusCode).toBe(304);
      expect(revalidated.rawPayload.length).toBe(0);
      expect(revalidated.headers["cache-control"]).toBe("private, max-age=86400");
    } finally {
      request.mockRestore();
    }
  });

  it("warms a newly imported title's poster and backdrop so the first card is served from cache (MA042)", async () => {
    await seedArtField("warm-movie", "poster", "https://image.tmdb.org/t/p/original/warm.jpg");
    await seedArtField("warm-movie", "backdrop", "https://image.tmdb.org/t/p/original/warm-bd.jpg");
    const asked: string[] = [];
    const request = vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(async (url) => {
      asked.push(String(url));
      return {
        statusCode: 200,
        headers: { "content-type": "image/jpeg" },
        body: Buffer.from([255, 216, 255, 217]),
        url: String(url),
        text: () => "",
        json: () => ({}),
      } as never;
    });
    try {
      runtime.events.live.emit("event", { type: "import.completed", resourceRef: "movie:warm-movie" });
      await vi.waitFor(() => expect(asked.length).toBe(3));
      expect(asked).toEqual([
        "https://image.tmdb.org/t/p/w500/warm.jpg",
        "https://image.tmdb.org/t/p/w342/warm.jpg",
        "https://image.tmdb.org/t/p/w1280/warm-bd.jpg",
      ]);
      const served = await app.inject({ method: "GET", url: "/api/v1/artwork/poster/warm-movie", headers: { cookie } });
      const backdrop = await app.inject({ method: "GET", url: "/api/v1/artwork/backdrop/warm-movie", headers: { cookie } });
      expect(served.statusCode).toBe(200);
      expect(backdrop.statusCode).toBe(200);
      // both came from the warmed cache: no further provider fetch
      expect(asked.length).toBe(3);
      // other events never fetch anything
      runtime.events.live.emit("event", { type: "grab.completed", resourceRef: "movie:warm-movie" });
      expect(asked.length).toBe(3);
    } finally {
      request.mockRestore();
    }
  });

  it("negotiates cached WebP posters with variant-specific ETags and keeps original fallback separate", async () => {
    await seedArtField("modern-cached-poster", "poster", "https://image.tmdb.org/t/p/original/modern-cache.png");
    const canvas = createCanvas(96, 144), context = canvas.getContext("2d"), pixels = context.createImageData(96, 144);
    let state = 17;
    for (let i = 0; i < pixels.data.length; i += 4) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      pixels.data[i] = state & 255; pixels.data[i + 1] = state >>> 8 & 255; pixels.data[i + 2] = state >>> 16 & 255; pixels.data[i + 3] = 255;
    }
    context.putImageData(pixels, 0, 0); const body = canvas.toBuffer("image/png");
    const request = vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(async (url) => ({
      statusCode: 200, headers: { "content-type": "image/png" }, body, url: String(url), text: () => "", json: () => ({}),
    }));
    const url = "/api/v1/artwork/poster/modern-cached-poster", accept = "image/webp,image/png;q=0.8";
    try {
      const modern = await app.inject({ url, headers: { cookie, accept } });
      expect(modern.statusCode, modern.body).toBe(200);
      expect(modern.headers["content-type"]).toContain("image/webp");
      expect(modern.rawPayload.length).toBeLessThan(body.length);
      expect(modern.headers["vary"]).toMatch(/accept/i);
      expect(modern.headers["cache-control"]).toBe("private, max-age=86400");
      const original = await app.inject({ url, headers: { cookie, accept: "image/png", "if-none-match": modern.headers.etag! } });
      expect(original.statusCode).toBe(200); expect(original.rawPayload).toEqual(body);
      expect(original.headers.etag).not.toBe(modern.headers.etag);
      const unchanged = await app.inject({ url, headers: { cookie, accept, "if-none-match": modern.headers.etag! } });
      expect(unchanged.statusCode).toBe(304); expect(unchanged.headers.vary).toMatch(/accept/i);
      expect(request).toHaveBeenCalledTimes(1);
    } finally { request.mockRestore(); }
  });

  it("fetches a display-sized TMDB poster, and the original when that size fails", async () => {
    await seedArtField("sized-art", "poster", "https://image.tmdb.org/t/p/original/sized.jpg");
    const asked: string[] = [];
    const request = vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(async (url) => {
      asked.push(String(url));
      const sized = String(url).includes("/w500/");
      return {
        statusCode: sized ? 404 : 200,
        headers: { "content-type": "image/jpeg" },
        body: Buffer.from([255, 216, 255, 217]),
        url: String(url),
        text: () => "",
        json: () => ({}),
      };
    });
    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/artwork/poster/sized-art",
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(asked).toEqual([
        "https://image.tmdb.org/t/p/w500/sized.jpg",
        "https://image.tmdb.org/t/p/original/sized.jpg",
      ]);
    } finally {
      request.mockRestore();
    }
  });

  it("rejects active image formats rather than serving SVG from the app origin", async () => {
    await seedArtField("active-art", "poster", "https://image.tmdb.org/active.svg");
    const request = vi
      .spyOn(SafeHttpClient.prototype, "request")
      .mockResolvedValue({
        statusCode: 200,
        headers: { "content-type": "image/svg+xml" },
        body: Buffer.from("<svg/>"),
        url: "https://image.tmdb.org/active.svg",
        text: () => "",
        json: () => ({}),
      });
    try {
      expect(
        (
          await app.inject({
            method: "GET",
            url: "/api/v1/artwork/poster/active-art",
            headers: { cookie },
          })
        ).statusCode
      ).toBe(502);
    } finally {
      request.mockRestore();
    }
  });

  it("does not advertise unusable or credential-bearing artwork", async () => {
    await seedArtField("credential-art", "poster", "https://user:secret@image.tmdb.org/a.jpg");
    expect(await artworkPresence(dbCtx.handle.db, ["credential-art"], "poster")).toEqual(new Set());
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/artwork/poster/credential-art",
          headers: { cookie },
        })
      ).statusCode
    ).toBe(404);
  });
  it("requires a session", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/artwork/poster/whatever" });
    expect(res.statusCode).toBe(401);
  });

  it("404s when the item has no stored artwork", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/artwork/poster/missing-id",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
    // Only a served image may be kept; errors and every other API response stay no-store.
    expect(res.headers["cache-control"]).toBe("no-store");
    const other = await app.inject({ method: "GET", url: "/api/v1/auth/session", headers: { cookie } });
    expect(other.headers["cache-control"]).toBe("no-store");
  });

  it("refuses to proxy a non-allowlisted host (open-proxy / SSRF guard)", async () => {
    await seedArtField("evil-id", "poster", "https://attacker.example/internal.jpg");
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/artwork/poster/evil-id",
      headers: { cookie },
    });
    // Rejected as "no artwork" BEFORE any fetch — the host allowlist is the gate.
    expect(res.statusCode).toBe(404);
  });

  it("refuses a plain-http URL even on an allowlisted host", async () => {
    await seedArtField("http-id", "poster", "http://image.tmdb.org/t/p/original/x.jpg");
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/artwork/poster/http-id",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });

  it("refuses a private-network host disguised as artwork", async () => {
    await seedArtField("ssrf-id", "backdrop", "https://169.254.169.254/latest/meta-data/");
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/artwork/backdrop/ssrf-id",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects an unknown artwork kind at the schema", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/artwork/logo/some-id",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("artwork source (OM021)", () => {
  it("names the recorded provider and host without the full URL", async () => {
    await seedArtField("source-cover", "cover", "https://covers.openlibrary.org/b/id/42-L.jpg?key=secret");
    const res = await app.inject({ method: "GET", url: "/api/v1/artwork/poster/source-cover/source", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ source: "provider", provider: "tmdb", host: "covers.openlibrary.org" });
    expect(res.body).not.toContain("secret");
  });

  it("says nothing is known when no artwork is stored", async () => {
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: "source-none", kind: "movie", created_at: nowIso(), updated_at: nowIso() })
      .execute();
    const res = await app.inject({ method: "GET", url: "/api/v1/artwork/poster/source-none/source", headers: { cookie } });
    expect(res.json()).toMatchObject({ source: "none", provider: null, host: null });
  });

  it("requires a session", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/artwork/poster/source-cover/source" });
    expect(res.statusCode).toBe(401);
  });
});
