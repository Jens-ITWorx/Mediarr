import { brotliDecompressSync } from "node:zlib";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerApiCompression } from "./plugins/compression.js";
import { etagFor, matchesIfNoneMatch, registerApiEtags } from "./plugins/etag.js";

/** MA032: list responses carry an ETag and answer 304 when the client already has the same bytes. */
let app: FastifyInstance;
let version = 1;
const list = () => ({ version, items: Array.from({ length: 50 }, (_, i) => ({ id: i, title: `Synthetic ${i}` })) });

beforeAll(async () => {
  app = Fastify();
  registerApiEtags(app);
  registerApiCompression(app);
  app.get("/api/v1/movies", async () => list());
  app.get("/api/v1/small", async () => ({ ok: true }));
  app.get("/api/v1/auth/session", async () => list());
  app.post("/api/v1/movies", async () => list());
  app.get("/api/v1/missing", async (_req, reply) => reply.code(404).send(list()));
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

describe("API ETags", () => {
  it("tags a list and answers 304 for the same tag", async () => {
    const first = await app.inject({ method: "GET", url: "/api/v1/movies" });
    expect(first.statusCode).toBe(200);
    const etag = String(first.headers.etag);
    expect(etag).toMatch(/^W\/"/);
    expect(etag).toBe(etagFor(first.payload));

    const again = await app.inject({ method: "GET", url: "/api/v1/movies", headers: { "if-none-match": etag } });
    expect(again.statusCode).toBe(304);
    expect(again.payload).toBe("");
    expect(again.headers.etag).toBe(etag);
  });

  it("sends the full list again once it changed", async () => {
    const first = await app.inject({ method: "GET", url: "/api/v1/movies" });
    version += 1;
    const changed = await app.inject({
      method: "GET",
      url: "/api/v1/movies",
      headers: { "if-none-match": String(first.headers.etag) },
    });
    expect(changed.statusCode).toBe(200);
    expect(JSON.parse(changed.payload).version).toBe(version);
    expect(changed.headers.etag).not.toBe(first.headers.etag);
  });

  it("tags the JSON, not the compressed bytes, and a 304 stays empty", async () => {
    const plain = await app.inject({ method: "GET", url: "/api/v1/movies" });
    const compressed = await app.inject({ method: "GET", url: "/api/v1/movies", headers: { "accept-encoding": "br" } });
    expect(compressed.headers["content-encoding"]).toBe("br");
    expect(compressed.headers.etag).toBe(plain.headers.etag);
    expect(JSON.parse(brotliDecompressSync(compressed.rawPayload).toString("utf8"))).toEqual(JSON.parse(plain.payload));
    const notModified = await app.inject({
      method: "GET",
      url: "/api/v1/movies",
      headers: { "accept-encoding": "br", "if-none-match": String(plain.headers.etag) },
    });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.headers["content-encoding"]).toBeUndefined();
  });

  it("leaves small bodies, sensitive routes, writes and errors untagged", async () => {
    for (const request of [
      { method: "GET" as const, url: "/api/v1/small" },
      { method: "GET" as const, url: "/api/v1/auth/session" },
      { method: "POST" as const, url: "/api/v1/movies" },
      { method: "GET" as const, url: "/api/v1/missing" },
    ]) {
      const res = await app.inject(request);
      expect(res.headers.etag, request.url).toBeUndefined();
    }
  });

  it("compares weak tags and lists", () => {
    expect(matchesIfNoneMatch('W/"a", W/"b"', 'W/"b"')).toBe(true);
    expect(matchesIfNoneMatch('"b"', 'W/"b"')).toBe(true);
    expect(matchesIfNoneMatch("*", 'W/"b"')).toBe(true);
    expect(matchesIfNoneMatch('W/"a"', 'W/"b"')).toBe(false);
    expect(matchesIfNoneMatch(undefined, 'W/"b"')).toBe(false);
  });
});
