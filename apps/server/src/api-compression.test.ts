import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { negotiateEncoding, registerApiCompression } from "./plugins/compression.js";

/** MA031: JSON from /api is compressed for browsers that ask, and never for sensitive routes. */
let app: FastifyInstance;
const big = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, title: `Synthetic title ${i}` })) };

beforeAll(async () => {
  app = Fastify();
  registerApiCompression(app);
  app.get("/api/v1/movies", async () => big);
  app.get("/api/v1/small", async () => ({ ok: true }));
  app.get("/api/v1/auth/session", async () => big);
  app.get("/api/v1/api-tokens", async () => big);
  app.get("/outside", async () => big);
  app.get("/api/v1/text", async (_req, reply) => reply.type("text/plain").send("x".repeat(5000)));
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

describe("negotiateEncoding", () => {
  it("prefers brotli, falls back to gzip and honours q=0", () => {
    expect(negotiateEncoding("gzip, deflate, br")).toBe("br");
    expect(negotiateEncoding("gzip")).toBe("gzip");
    expect(negotiateEncoding("br;q=0, gzip;q=0.5")).toBe("gzip");
    expect(negotiateEncoding("identity")).toBeNull();
    expect(negotiateEncoding("*")).toBe("br");
    expect(negotiateEncoding(undefined)).toBeNull();
  });
});

describe("API compression", () => {
  it("brotli-compresses a large JSON list and the body decodes to the same JSON", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/movies", headers: { "accept-encoding": "br, gzip" } });
    expect(res.headers["content-encoding"]).toBe("br");
    expect(String(res.headers.vary)).toMatch(/accept-encoding/i);
    const plain = brotliDecompressSync(res.rawPayload).toString("utf8");
    expect(JSON.parse(plain)).toEqual(big);
    expect(res.rawPayload.length).toBeLessThan(Buffer.byteLength(plain) / 3);
  });

  it("uses gzip when that is all the client offers", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/movies", headers: { "accept-encoding": "gzip" } });
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(gunzipSync(res.rawPayload).toString("utf8"))).toEqual(big);
  });

  it("leaves small bodies, non-JSON, other paths and clients without accept-encoding alone", async () => {
    for (const [url, headers] of [
      ["/api/v1/small", { "accept-encoding": "br" }],
      ["/api/v1/text", { "accept-encoding": "br" }],
      ["/outside", { "accept-encoding": "br" }],
      ["/api/v1/movies", {}],
    ] as const) {
      const res = await app.inject({ method: "GET", url, headers });
      expect(res.headers["content-encoding"], url).toBeUndefined();
    }
  });

  it("never compresses sign-in, session or token responses (BREACH)", async () => {
    for (const url of ["/api/v1/auth/session", "/api/v1/api-tokens"]) {
      const res = await app.inject({ method: "GET", url, headers: { "accept-encoding": "br" } });
      expect(res.headers["content-encoding"], url).toBeUndefined();
      expect(JSON.parse(res.payload)).toEqual(big);
    }
  });
});
